import {chromium, type Browser, type BrowserContext, type CDPSession, type Page} from 'playwright-core';
import {Result} from 'ts-results-es';
import type {RawData, WebSocket} from 'ws';

import type {ApiError} from '@proxy/utils';
import {liveViewInputSchema, type LiveViewEvent, type LiveViewInput} from '@proxy/contracts/live-view';

import {log, serializeError} from '../../observability/log';
import {listTargets, targetIdOf} from './targets';

/**
 * A tab of a browser profile's browser shown to the person in the web app
 * (`@proxy/contracts/live-view`): the api connects to the browser over the Chrome DevTools
 * Protocol, as it does to drive it, and streams pictures of the tab's page to the person's socket
 * as the page changes, putting what they do into it in turn, so the view is the web app's own, the
 * same whichever backend runs the browser and whatever the person's browser lets a framed site
 * keep. A tab the shown one opens, as a sign-in's popup, is shown in its place, and the one before
 * once it closes, as are those open already as the view starts. Other tabs of the browser, tasks'
 * browsing at the same time, are neither shown nor touched: each is painted where it is, none
 * brought to the front. What the person does in the view is a use of the tab, noted at most every
 * half a minute, so the tab is kept for as long as they work in it. The view holds its connection
 * for as long as the socket is open, and ends once the tab is no longer the person's, checked every
 * few seconds, or closes.
 */

// How long connecting may take before the browser counts as out of reach.
const CONNECT_MS = 15_000;

// How often the view checks the browser is still the person's, and pings the socket, so a proxy
// in between doesn't close it while the page is still and no pictures go.
const CHECK_MS = 5_000;
const PING_EVERY = 6;

// How often what the person does is noted as a use of the tab, at most: often enough for the
// sweeper's half an hour, seldom enough that typing doesn't write to the database on every key.
export const USE_NOTED_MS = 30_000;

// The pictures: JPEGs at the browser's own size, up to a large screen's.
const SCREENCAST = {format: 'jpeg', quality: 80, maxWidth: 1920, maxHeight: 1080} as const;

const UNREACHABLE = 'The browser could not be reached. Try again in a moment.';
const CLOSED = 'The browser was closed.';
const TAB_CLOSED = 'The tab was closed.';

// The CDP commands what the person does comes to, typed as much as they are used.
type MouseButton = 'none' | 'left' | 'middle' | 'right';
type InputCommand =
	| {
			method: 'Input.dispatchMouseEvent';
			params: {
				type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
				x: number;
				y: number;
				modifiers: number;
				button?: MouseButton;
				buttons?: number;
				clickCount?: number;
				deltaX?: number;
				deltaY?: number;
			};
	  }
	| {
			method: 'Input.dispatchKeyEvent';
			params: {
				type: 'keyDown' | 'rawKeyDown' | 'keyUp';
				key: string;
				code: string;
				windowsVirtualKeyCode: number;
				modifiers: number;
				text?: string;
				unmodifiedText?: string;
			};
	  }
	| {method: 'Input.insertText'; params: {text: string}};

const MOUSE_TYPES = {down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved'} as const;

/** The CDP command for what the person did on the page; null for what is the browser's to do, going back or to an address. */
export function inputCommand(input: LiveViewInput): InputCommand | null {
	if (input.type === 'mouse') {
		const {action, x, y, button, buttons, clicks, modifiers} = input;
		return {method: 'Input.dispatchMouseEvent', params: {type: MOUSE_TYPES[action], x, y, button, buttons, clickCount: clicks, modifiers}};
	}
	if (input.type === 'wheel') {
		const {x, y, deltaX, deltaY, modifiers} = input;
		return {method: 'Input.dispatchMouseEvent', params: {type: 'mouseWheel', x, y, deltaX, deltaY, modifiers}};
	}
	if (input.type === 'key') {
		const {key, code, keyCode, modifiers} = input;
		if (input.action === 'up') {
			return {method: 'Input.dispatchKeyEvent', params: {type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers}};
		}
		// A key that types something goes down with it, which the page then gets; one that doesn't, raw.
		if (input.text === undefined) {
			return {method: 'Input.dispatchKeyEvent', params: {type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers}};
		}
		return {method: 'Input.dispatchKeyEvent', params: {type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers, text: input.text, unmodifiedText: input.text}};
	}
	if (input.type === 'text') {
		return {method: 'Input.insertText', params: {text: input.text}};
	}
	return null;
}

/**
 * The address typed into the view's address bar, as the browser goes to it: one without a scheme
 * over https; null for anything but a web page's, which the person's own browser wouldn't open
 * from there either.
 */
export function typedAddress(typed: string): string | null {
	const trimmed = typed.trim();
	const whole = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
	if (!URL.canParse(whole)) {
		return null;
	}
	const address = new URL(whole);
	if (address.protocol !== 'https:' && address.protocol !== 'http:') {
		return null;
	}
	return address.href;
}

/** The input sent as a text message, where it is one the view knows. */
function readInput(data: RawData): LiveViewInput | null {
	const parsed = Result.wrap((): unknown => JSON.parse(data.toString()));
	if (parsed.isErr()) {
		return null;
	}
	const input = liveViewInputSchema.safeParse(parsed.value);
	return input.success ? input.data : null;
}

/**
 * What the live view is of: where the browser is reached, the tab's id in it, why the tab is no
 * longer the person's, null while it is, and how a use of it is noted.
 */
export type LiveViewTarget = {
	cdpUrl: string;
	targetId: string;
	ended: () => Promise<Result<string | null, ApiError>>;
	used: () => Promise<Result<void, ApiError>>;
	// What its log lines say it is.
	describe: Record<string, string>;
};

// The tab's page, with the tabs it opened that are still open, each opened by the one before, as
// a sign-in's popup opening another; none where the browser has no such tab any more.
async function pagesFrom(browser: Browser, context: BrowserContext, targetId: string): Promise<Page[]> {
	const targets = await listTargets(browser);
	const ids = await Promise.all(context.pages().map(async (page) => ({page, id: (await targetIdOf(context, page)).unwrapOr(null)})));
	const pageOf = (id: string) => ids.find((each) => each.id === id)?.page;
	const tab = pageOf(targetId);
	if (tab === undefined) {
		return [];
	}
	const pages = [tab];
	const seen = new Set([targetId]);
	for (let opener = targetId; ;) {
		const opened = targets.unwrapOr([]).findLast((each) => each.openerId === opener && !seen.has(each.targetId));
		const page = opened === undefined ? undefined : pageOf(opened.targetId);
		if (opened === undefined || page === undefined) {
			return pages;
		}
		pages.push(page);
		seen.add(opened.targetId);
		opener = opened.targetId;
	}
}

/** Streams the tab at `target` to the socket, and what the person does there into it, until either ends. */
export async function runLiveView(socket: WebSocket, target: LiveViewTarget): Promise<void> {
	const connected = await Result.wrapAsync(() => chromium.connectOverCDP(target.cdpUrl, {timeout: CONNECT_MS}));
	if (connected.isErr()) {
		log.warn('A live view could not reach its browser', {...target.describe, ...serializeError(connected.error)});
		endSocket(socket, UNREACHABLE);
		return;
	}
	const browser = connected.value;
	const context = browser.contexts()[0];
	const pages = context === undefined ? [] : await pagesFrom(browser, context, target.targetId);
	if (context === undefined || pages.length === 0 || socket.readyState !== socket.OPEN) {
		await Result.wrapAsync(() => browser.close());
		endSocket(socket, context !== undefined && pages.length === 0 ? TAB_CLOSED : UNREACHABLE);
		return;
	}
	liveView(socket, browser, pages, target);
}

function send(socket: WebSocket, event: LiveViewEvent): void {
	if (socket.readyState !== socket.OPEN) {
		return;
	}
	socket.send(JSON.stringify(event));
}

// Says why the view ended, where it is still open, and closes it.
function endSocket(socket: WebSocket, message: string | null): void {
	if (message !== null) {
		send(socket, {type: 'ended', message});
	}
	if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
		socket.close(1000);
	}
}

type Shown = {page: Page; cdp: CDPSession};

type Frame = {data: string; sessionId: number; metadata: {deviceWidth: number; deviceHeight: number}};

function liveView(socket: WebSocket, browser: Browser, pages: Page[], target: LiveViewTarget): void {
	const started = Date.now();
	// The tab, and the tabs opened from it still open, the newest shown.
	const [tab] = pages;
	const opened = [...pages];
	// The page shown, and the one being made the shown, which a newer one passes over.
	let shown: Shown | null = null;
	let showing: Page | null = null;
	let viewport = {width: 0, height: 0};
	let frames = 0;
	let ticks = 0;
	let over = false;
	// When a use of the tab was last noted; none yet, so the first input notes one.
	let noted: number | null = null;

	const end = async (message: string | null, why: string): Promise<void> => {
		if (over) {
			return;
		}
		over = true;
		clearInterval(check);
		endSocket(socket, message);
		await Result.wrapAsync(() => browser.close());
		log.info('A live view ended', {...target.describe, why, frames, durationMs: Date.now() - started});
	};

	// Each picture to the socket, the next asked for once it is sent, so a slow connection gets
	// fewer rather than a queue of old ones.
	const onFrame = (cdp: CDPSession, {data, sessionId, metadata}: Frame): void => {
		if (shown?.cdp !== cdp || socket.readyState !== socket.OPEN) {
			return;
		}
		const width = Math.round(metadata.deviceWidth);
		const height = Math.round(metadata.deviceHeight);
		if (width !== viewport.width || height !== viewport.height) {
			viewport = {width, height};
			send(socket, {type: 'viewport', width, height});
		}
		frames += 1;
		socket.send(Buffer.from(data, 'base64'), () => {
			void Result.wrapAsync(() => cdp.send('Page.screencastFrameAck', {sessionId}));
		});
	};

	const show = async (page: Page): Promise<void> => {
		showing = page;
		const previous = shown;
		shown = null;
		if (previous !== null) {
			void Result.wrapAsync(() => previous.cdp.detach());
		}
		const session = await Result.wrapAsync(() => page.context().newCDPSession(page));
		if (session.isErr()) {
			// A page closed on the way: its close shows the next.
			return;
		}
		const cdp = session.value;
		if (showing !== page || over) {
			void Result.wrapAsync(() => cdp.detach());
			return;
		}
		shown = {page, cdp};
		cdp.on('Page.screencastFrame', (frame) => onFrame(cdp, frame));
		send(socket, {type: 'page', url: page.url()});
		const screencast = await Result.wrapAsync(() => cdp.send('Page.startScreencast', SCREENCAST));
		if (screencast.isErr()) {
			log.warn('A live view could not show a page', {...target.describe, ...serializeError(screencast.error)});
		}
	};

	const watch = (page: Page): void => {
		page.on('popup', (popup) => {
			if (over) {
				return;
			}
			opened.push(popup);
			watch(popup);
			void show(popup);
		});
		page.on('close', () => {
			const at = opened.indexOf(page);
			if (at !== -1) {
				opened.splice(at, 1);
			}
			if (over) {
				return;
			}
			if (page === tab) {
				void end(TAB_CLOSED, 'its tab closed');
				return;
			}
			const back = opened.at(-1);
			if (showing === page && back !== undefined) {
				void show(back);
			}
		});
		page.on('framenavigated', (frame) => {
			if (shown?.page === page && frame === page.mainFrame()) {
				send(socket, {type: 'page', url: frame.url()});
			}
		});
	};

	const apply = (input: LiveViewInput): void => {
		const on = shown;
		if (on === null) {
			return;
		}
		const command = inputCommand(input);
		if (command !== null) {
			// Not waited for: the connection keeps them in order, and a page that ignores one is no failure.
			void Result.wrapAsync(() => sendInput(on.cdp, command));
			return;
		}
		void Result.wrapAsync(() => browse(on.page, input));
	};

	const check = setInterval(() => {
		ticks += 1;
		if (ticks % PING_EVERY === 0 && socket.readyState === socket.OPEN) {
			socket.ping();
		}
		void (async () => {
			const ended = await target.ended();
			if (ended.isErr()) {
				// Asked again next time: a database that blinks doesn't end the view.
				return;
			}
			if (ended.value !== null) {
				await end(ended.value, 'no longer the person’s');
			}
		})();
	}, CHECK_MS);

	// What the person did noted as a use of the tab, where none was for a while. One that fails is
	// noted with the next input after: the database blinking doesn't end the view.
	const noteUse = (): void => {
		const now = Date.now();
		if (noted !== null && now - noted < USE_NOTED_MS) {
			return;
		}
		noted = now;
		void (async () => {
			const used = await target.used();
			if (used.isErr()) {
				noted = null;
				log.warn('A live view could not note a use of its tab', {...target.describe, ...serializeError(used.error)});
			}
		})();
	};

	socket.on('message', (data, isBinary) => {
		const input = isBinary ? null : readInput(data);
		if (input === null) {
			return;
		}
		noteUse();
		apply(input);
	});
	socket.on('close', () => void end(null, 'the person left'));
	socket.on('error', (error) => {
		log.warn('A live view’s socket failed', {...target.describe, ...serializeError(error)});
		void end(null, 'its socket failed');
	});
	browser.on('disconnected', () => void end(CLOSED, 'its browser went away'));
	for (const page of opened) {
		watch(page);
	}
	log.info('A live view started', target.describe);
	const newest = opened.at(-1);
	if (newest !== undefined) {
		void show(newest);
	}
}

async function sendInput(cdp: CDPSession, command: InputCommand): Promise<void> {
	if (command.method === 'Input.dispatchMouseEvent') {
		await cdp.send(command.method, command.params);
		return;
	}
	if (command.method === 'Input.dispatchKeyEvent') {
		await cdp.send(command.method, command.params);
		return;
	}
	await cdp.send(command.method, command.params);
}

// Going back, forward, again or to an address, as the person's own browser's buttons do; waited
// for no further than the browser's going, as the page loading shows in the view.
async function browse(page: Page, input: LiveViewInput): Promise<void> {
	if (input.type === 'history' && input.action === 'back') {
		await page.goBack({waitUntil: 'commit'});
		return;
	}
	if (input.type === 'history' && input.action === 'forward') {
		await page.goForward({waitUntil: 'commit'});
		return;
	}
	if (input.type === 'history') {
		await page.reload({waitUntil: 'commit'});
		return;
	}
	if (input.type !== 'go') {
		return;
	}
	const address = typedAddress(input.url);
	if (address === null) {
		return;
	}
	await page.goto(address, {waitUntil: 'commit'});
}

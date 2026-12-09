import type {Browser, CDPSession, Page} from 'playwright-core';
import {Result} from 'ts-results-es';
import type {RawData, WebSocket} from 'ws';

import type {ApiError} from '@proxy/utils';
import type {TabAt} from '@proxy/db/browser-session';
import {liveViewInputSchema, type LiveViewController, type LiveViewEvent, type LiveViewInput} from '@proxy/contracts/live-view';

import {log, serializeError} from '../../observability/log';
import {bounded, connect, UNREACHABLE} from './cdp';
import {currentTab} from './targets';

/**
 * A browser of a browser profile shown to the person in the web app (`@proxy/contracts/live-view`):
 * pictures of its tab's page streamed to their socket over the Chrome DevTools Protocol, and, while
 * the tab is theirs to drive, what they do put into it; while an agent drives it, they only watch,
 * what they send ignored and nothing of it a use of the tab. Who drives it is checked every few
 * seconds and told the web app as it changes. A popup the page opens, as a sign-in's an agent's
 * step opens, is shown in its place until it closes, then the page shown before it. The view ends
 * once the tab is closed or asleep, or its browser has no tab left.
 */

// How often the view checks who drives the tab and that it is still there, and pings the socket, so
// a proxy in between doesn't close it while the page is still and no pictures go.
const CHECK_MS = 5_000;
const PING_EVERY = 6;

// How often what the person does is noted as a use of the tab, at most: often enough for the
// sweeper's 5 minutes, seldom enough that typing doesn't write to the database on every key.
export const USE_NOTED_MS = 30_000;

// The pictures: JPEGs at the browser's own size, up to a large screen's.
const SCREENCAST = {format: 'jpeg', quality: 80, maxWidth: 1920, maxHeight: 1080} as const;

const CLOSED = 'The browser was closed.';
const TAB_CLOSED = 'The tab was closed.';

const MOUSE_TYPES = {down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved'} as const;

/** The CDP command for what the person did on the page; null for what is the browser's to do, going back or to an address. */
export function inputCommand(input: LiveViewInput) {
	if (input.type === 'mouse') {
		const {action, x, y, button, buttons, clicks, modifiers} = input;
		// A button held presses as hard as a real mouse's says it does; none held, not at all.
		const force = buttons > 0 ? {force: 0.5} : {};
		return {method: 'Input.dispatchMouseEvent', params: {type: MOUSE_TYPES[action], x, y, button, buttons, clickCount: clicks, modifiers, ...force}} as const;
	}
	if (input.type === 'wheel') {
		const {x, y, deltaX, deltaY, modifiers} = input;
		return {method: 'Input.dispatchMouseEvent', params: {type: 'mouseWheel', x, y, deltaX, deltaY, modifiers}} as const;
	}
	if (input.type === 'key') {
		const {key, code, keyCode, modifiers} = input;
		if (input.action === 'up') {
			return {method: 'Input.dispatchKeyEvent', params: {type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers}} as const;
		}
		// A key that types something goes down with it, which the page then gets; one that doesn't, raw.
		if (input.text === undefined) {
			return {method: 'Input.dispatchKeyEvent', params: {type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers}} as const;
		}
		return {method: 'Input.dispatchKeyEvent', params: {type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers, text: input.text, unmodifiedText: input.text}} as const;
	}
	if (input.type === 'text') {
		return {method: 'Input.insertText', params: {text: input.text}} as const;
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

// Where the page shown is, noted with a use; null where it won't say.
async function whereShown(page: Page | null): Promise<TabAt | null> {
	if (page === null) {
		return null;
	}
	const title = await Result.wrapAsync(() => bounded(page.title()));
	return title.isErr() ? null : {url: page.url(), title: title.value};
}

/** The input sent as a text message, where it is one the view knows. */
function readInput(data: RawData): LiveViewInput | null {
	const parsed = Result.wrap((): unknown => JSON.parse(data.toString()));
	return parsed.isOk() ? (liveViewInputSchema.safeParse(parsed.value).data ?? null) : null;
}

/** Who drives the tab a live view shows; or why the view ends, as it was closed or put to sleep. */
export type Shown = {kind: 'driven'; by: LiveViewController} | {kind: 'ended'; message: string};

/**
 * What the live view is of: where the browser is, the tab's id in it, who drives it as the view
 * opens, who does now or why the view ends, and how a use of it by the person is noted, with where
 * it is where known.
 */
export type LiveViewTarget = {
	cdpUrl: string;
	targetId: string;
	by: LiveViewController;
	shown: () => Promise<Result<Shown, ApiError>>;
	used: (at: TabAt | null) => Promise<Result<void, ApiError>>;
	// What its log lines say it is.
	describe: Record<string, string>;
};

/** Streams the tab at `target` to the socket, and what the person does there into it while they drive it, until either ends. */
export async function runLiveView(socket: WebSocket, target: LiveViewTarget): Promise<void> {
	const connected = await connect(target.cdpUrl);
	if (connected.isErr()) {
		log.warn('A live view could not reach its browser', {...target.describe, ...serializeError(connected.error)});
		endSocket(socket, UNREACHABLE);
		return;
	}
	const browser = connected.value;
	const context = browser.contexts()[0];
	const tab = context === undefined ? null : await currentTab(context, target.targetId);
	if (context === undefined || tab === null || socket.readyState !== socket.OPEN) {
		await Result.wrapAsync(() => browser.close());
		endSocket(socket, context !== undefined && tab === null ? TAB_CLOSED : UNREACHABLE);
		return;
	}
	liveView(socket, browser, context.pages(), tab.page, target);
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

function liveView(socket: WebSocket, browser: Browser, pages: Page[], first: Page, target: LiveViewTarget): void {
	const started = Date.now();
	// The browser's tabs still open, and those shown, the one shown now last: a popup goes on it as
	// it opens, and off as it closes, the one before shown again.
	const opened = [...pages];
	const trail = [first];
	// The page shown, and the one being made the shown, which a newer one passes over.
	let shown: {page: Page; cdp: CDPSession} | null = null;
	let showing: Page | null = null;
	let viewport = {width: 0, height: 0};
	let frames = 0;
	let ticks = 0;
	let over = false;
	// Who drives the tab, as last told: the person's input goes into it only while they do.
	let by = target.by;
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

	// Ends the view as the tab says, where it was closed or put to sleep, as its browser closing with
	// it may come first; else with `fallback`.
	const endAsShown = async (fallback: string, why: string): Promise<void> => {
		if (over) {
			return;
		}
		const shownNow = await target.shown();
		const message = shownNow.isOk() && shownNow.value.kind === 'ended' ? shownNow.value.message : fallback;
		await end(message, why);
	};

	// Who drives the tab now, told the web app where it changed; the first input of the person's
	// once it is theirs is noted as a use.
	const drivenBy = (now: LiveViewController): void => {
		if (now === by) {
			return;
		}
		by = now;
		noted = null;
		send(socket, {type: 'control', by});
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
		// Each picture to the socket, the next asked for once it is sent, so a slow connection gets
		// fewer rather than a queue of old ones.
		cdp.on('Page.screencastFrame', ({data, sessionId, metadata}) => {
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
			socket.send(Buffer.from(data, 'base64'), () => void Result.wrapAsync(() => cdp.send('Page.screencastFrameAck', {sessionId})));
		});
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
			trail.push(popup);
			watch(popup);
			void show(popup);
		});
		page.on('close', () => {
			for (const list of [opened, trail]) {
				const at = list.indexOf(page);
				if (at !== -1) {
					list.splice(at, 1);
				}
			}
			if (over || showing !== page) {
				return;
			}
			const back = trail.at(-1) ?? opened.at(-1);
			if (back === undefined) {
				void endAsShown(TAB_CLOSED, 'its last tab closed');
				return;
			}
			void show(back);
		});
		page.on('framenavigated', (frame) => {
			if (shown?.page === page && frame === page.mainFrame()) {
				send(socket, {type: 'page', url: frame.url()});
			}
		});
	};

	const check = setInterval(() => {
		ticks += 1;
		if (ticks % PING_EVERY === 0 && socket.readyState === socket.OPEN) {
			socket.ping();
		}
		// One that fails is asked again next time: a database that blinks doesn't end the view.
		void target.shown().then(async (shownNow) => {
			if (shownNow.isErr() || over) {
				return;
			}
			if (shownNow.value.kind === 'ended') {
				await end(shownNow.value.message, 'closed or asleep');
				return;
			}
			drivenBy(shownNow.value.by);
		});
	}, CHECK_MS);

	// What the person did noted as a use of the tab, where none was for a while, with the page shown.
	// One that fails is noted with the next input after: the database blinking doesn't end the view.
	const noteUse = (): void => {
		const now = Date.now();
		if (noted !== null && now - noted < USE_NOTED_MS) {
			return;
		}
		noted = now;
		void whereShown(shown?.page ?? null)
			.then((at) => target.used(at))
			.then((used) => {
				if (used.isErr()) {
					noted = null;
					log.warn('A live view could not note a use of its tab', {...target.describe, ...serializeError(used.error)});
				}
			});
	};

	socket.on('message', (data, isBinary) => {
		// Watching a tab an agent drives, the person's input is none of the tab's, nor a use of it.
		const input = isBinary || by !== 'person' ? null : readInput(data);
		if (input === null) {
			return;
		}
		noteUse();
		const on = shown;
		if (on === null) {
			return;
		}
		const command = inputCommand(input);
		if (command !== null) {
			// Not waited for: the connection keeps them in order, and a page that ignores one is no failure.
			void Result.wrapAsync(() => on.cdp.send(command.method, command.params));
			return;
		}
		void Result.wrapAsync(() => browse(on.page, input));
	});
	socket.on('close', () => void end(null, 'the person left'));
	socket.on('error', (error) => {
		log.warn('A live view’s socket failed', {...target.describe, ...serializeError(error)});
		void end(null, 'its socket failed');
	});
	browser.on('disconnected', () => void endAsShown(CLOSED, 'its browser went away'));
	for (const page of opened) {
		watch(page);
	}
	log.info('A live view started', {...target.describe, by});
	send(socket, {type: 'control', by});
	void show(first);
}

// Going back, forward, again or to an address, as the person's own browser's buttons do; waited
// for no further than the browser's going, as the page loading shows in the view.
async function browse(page: Page, input: LiveViewInput): Promise<void> {
	const commit = {waitUntil: 'commit'} as const;
	if (input.type === 'history') {
		await {back: () => page.goBack(commit), forward: () => page.goForward(commit), reload: () => page.reload(commit)}[input.action]();
		return;
	}
	const address = input.type === 'go' ? typedAddress(input.url) : null;
	if (address !== null) {
		await page.goto(address, commit);
	}
}

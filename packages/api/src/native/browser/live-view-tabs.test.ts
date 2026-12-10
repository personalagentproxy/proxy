import {afterEach, beforeEach, describe, expect, jest, mock, setSystemTime, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import type {TabAt} from '@proxy/db/browser-session';
import {ApiErr, type ApiError} from '@proxy/utils';
import type {LiveViewController} from '@proxy/contracts/live-view';
import type {WebSocket} from 'ws';

import type {Shown} from './live-view';

/**
 * The live view of a browser, on a stand-in whose tabs open popups, show pictures and close as a
 * test says, and a stand-in socket that keeps what it was sent: which page is shown, as the tab opens
 * a sign-in's popup and it closes, when the view ends, who it says drives the tab, and how often
 * what the person does is put into the browser and noted as a use of it.
 */

type Handler = (value?: unknown) => void;

// A tab of the browser: its id and address, and its listeners.
type FakePage = {targetId: string; address: string; handlers: Map<string, Handler[]>};

const tabs: FakePage[] = [];
// Which tab each screencast was started on, in order.
const screencasts: string[] = [];
// The input put into the browser, by its CDP method, in order.
const inputs: string[] = [];
// Each tab's screencast's listener, by its id, to send it a picture.
const pictures = new Map<string, Handler>();

function emit(page: FakePage, event: string, value?: unknown) {
	for (const handler of page.handlers.get(event) ?? []) {
		handler(value);
	}
}

function pageObject(page: FakePage) {
	const frame = {url: () => page.address};
	return {
		url: () => page.address,
		title: async () => 'Your orders',
		mainFrame: () => frame,
		context: () => context,
		on: (event: string, handler: Handler) => void page.handlers.set(event, [...(page.handlers.get(event) ?? []), handler]),
		goto: async (url: string) => void inputs.push(`goto ${url}`),
	};
}

const objects = new Map<FakePage, ReturnType<typeof pageObject>>();
const objectOf = (page: FakePage) => objects.get(page) ?? objects.set(page, pageObject(page)).get(page)!;

const context = {
	pages: () => tabs.map(objectOf),
	newCDPSession: async (object: ReturnType<typeof pageObject>) => {
		const page = tabs.find((each) => objectOf(each) === object);
		return {
			send: async (method: string) => {
				if (method === 'Target.getTargetInfo') {
					return {targetInfo: {targetId: page?.targetId}};
				}
				if (method === 'Page.startScreencast') {
					screencasts.push(page?.targetId ?? '');
				}
				if (method.startsWith('Input.')) {
					inputs.push(method);
				}
				return {};
			},
			on: (event: string, handler: Handler) => {
				if (event === 'Page.screencastFrame') {
					pictures.set(page?.targetId ?? '', handler);
				}
			},
			detach: async () => undefined,
		};
	},
};

// The browser's listeners, as its connection's going away is told.
const browserHandlers = new Map<string, Handler>();
const browser = {
	contexts: () => [context],
	close: async () => undefined,
	on: (event: string, handler: Handler) => void browserHandlers.set(event, handler),
};

mock.module('playwright-core', () => ({chromium: {connectOverCDP: async () => browser}}));

const {runLiveView, USE_NOTED_MS} = await import('./live-view');

// A socket that keeps the events sent as JSON, how many pictures it was sent, and whether it was
// closed; `receive` hands the view a message from the web app.
function fakeSocket() {
	const sent: unknown[] = [];
	const state = {closed: false, pictures: 0};
	const listeners = new Map<string, Array<(data: unknown, isBinary: boolean) => void>>();
	const socket = {
		OPEN: 1,
		CONNECTING: 0,
		get readyState() {
			return state.closed ? 3 : 1;
		},
		send: (data: unknown, done?: () => void) => {
			if (typeof data === 'string') {
				sent.push(JSON.parse(data));
				return;
			}
			state.pictures += 1;
			done?.();
		},
		close: () => void (state.closed = true),
		ping: () => undefined,
		on: (event: string, listener: (data: unknown, isBinary: boolean) => void) => void listeners.set(event, [...(listeners.get(event) ?? []), listener]),
	};
	const receive = (message: object) => {
		for (const listener of listeners.get('message') ?? []) {
			listener(Buffer.from(JSON.stringify(message)), false);
		}
	};
	return {socket: socket as unknown as WebSocket, sent, state, receive};
}

function tab(targetId: string, address: string): FakePage {
	const page: FakePage = {targetId, address, handlers: new Map()};
	tabs.push(page);
	return page;
}

function close(page: FakePage) {
	tabs.splice(tabs.indexOf(page), 1);
	emit(page, 'close');
}

// The pages the view said it showed, by address.
const shown = (sent: unknown[]) => sent.flatMap((event) => (typeof event === 'object' && event !== null && 'type' in event && event.type === 'page' && 'url' in event ? [event.url] : []));

// What the view goes on to do, its stand-ins answering at once, with no clock, which a test may fake.
const settle = async () => {
	for (let turn = 0; turn < 50; turn++) {
		await Promise.resolve();
	}
};

// Who said what of the events, the control ones alone.
const controls = (sent: unknown[]) => sent.flatMap((event) => (typeof event === 'object' && event !== null && 'type' in event && event.type === 'control' && 'by' in event ? [event.by] : []));

// Each use of the browser the view noted.
const used = mock(async (_at: TabAt | null): Promise<Result<void, ApiError>> => Ok(undefined));

// Who drives the tab now, or why the view ends, as the view asks every few seconds.
let shownNow: Shown = {kind: 'driven', by: 'person'};
const shownTab = mock(async (): Promise<Result<Shown, ApiError>> => Ok(shownNow));

function view(socket: WebSocket, targetId: string, by: LiveViewController = 'person') {
	return runLiveView(socket, {cdpUrl: 'wss://browsers.test/b1', targetId, by, shown: shownTab, used, describe: {}});
}

// A picture of the tab's page, as its screencast sends one.
function picture(targetId: string) {
	pictures.get(targetId)?.({data: '', sessionId: 1, metadata: {deviceWidth: 1280, deviceHeight: 720}});
}

const MOVE = {type: 'mouse', action: 'move', x: 10, y: 10, button: 'none', buttons: 0, clicks: 0, modifiers: 0};

beforeEach(() => {
	tabs.length = 0;
	screencasts.length = 0;
	inputs.length = 0;
	pictures.clear();
	browserHandlers.clear();
	objects.clear();
	used.mockClear();
	shownTab.mockClear();
	shownNow = {kind: 'driven', by: 'person'};
});

afterEach(() => {
	jest.useRealTimers();
	setSystemTime();
});

describe('the live view of a browser', () => {
	test('shows the tab asked for, not another tab of the browser, nor the newest', async () => {
		tab('A', 'https://accounts.example.org/');
		tab('B', 'https://shop.example.com/cart');
		const {socket, sent} = fakeSocket();
		await view(socket, 'A');
		await settle();

		expect(shown(sent)).toEqual(['https://accounts.example.org/']);
		expect(screencasts).toEqual(['A']);
	});

	test('follows a popup the tab opens, and goes back to the tab once it closes', async () => {
		const own = tab('A', 'https://shop.example.com/');
		const {socket, sent} = fakeSocket();
		await view(socket, 'A');
		await settle();

		const popup = tab('P', 'https://accounts.example.org/oauth');
		emit(own, 'popup', objectOf(popup));
		await settle();
		expect(shown(sent)).toEqual(['https://shop.example.com/', 'https://accounts.example.org/oauth']);
		expect(screencasts).toEqual(['A', 'P']);

		close(popup);
		await settle();
		expect(shown(sent).at(-1)).toBe('https://shop.example.com/');
		expect(screencasts).toEqual(['A', 'P', 'A']);
	});

	test('where the tab asked for closed, as a sign-in’s popup closes itself, shows the last of the others', async () => {
		tab('A', 'https://shop.example.com/');
		tab('B', 'https://shop.example.com/cart');
		const {socket, sent} = fakeSocket();
		await view(socket, 'P');
		await settle();

		expect(shown(sent)).toEqual(['https://shop.example.com/cart']);
	});

	test('once the tab shown closes, shows another still open, and ends once none is, saying so', async () => {
		const own = tab('A', 'https://shop.example.com/');
		const other = tab('B', 'https://shop.example.com/cart');
		const {socket, sent, state} = fakeSocket();
		await view(socket, 'A');
		await settle();

		close(own);
		await settle();
		expect(shown(sent)).toEqual(['https://shop.example.com/', 'https://shop.example.com/cart']);
		expect(state.closed).toBe(false);

		close(other);
		await settle();
		expect(sent.at(-1)).toEqual({type: 'ended', message: 'The tab was closed.'});
		expect(state.closed).toBe(true);
	});

	test('of a browser with no tab left, ends at once, saying so', async () => {
		const {socket, sent, state} = fakeSocket();
		await view(socket, 'A');

		expect(sent).toEqual([{type: 'ended', message: 'The tab was closed.'}]);
		expect(state.closed).toBe(true);
		expect(screencasts).toEqual([]);
	});

	test('notes what the person does as a use of the tab, at once and then at most every half a minute, and nothing they don’t', async () => {
		const start = new Date('2026-12-08T12:00:00Z');
		setSystemTime(start);
		tab('A', 'https://shop.example.com/');
		const {socket, receive} = fakeSocket();
		await view(socket, 'A');
		await settle();
		expect(used).not.toHaveBeenCalled();

		receive({type: 'mouse', action: 'move', x: 10, y: 10, button: 'none', buttons: 0, clicks: 0, modifiers: 0});
		receive({type: 'text', text: 'dana@example.com'});
		receive({type: 'go', url: 'example.org'});
		await settle();
		expect(used.mock.calls).toEqual([[{url: 'https://shop.example.com/', title: 'Your orders'}]]);

		setSystemTime(new Date(start.getTime() + USE_NOTED_MS - 1));
		receive({type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0});
		await settle();
		expect(used).toHaveBeenCalledTimes(1);

		setSystemTime(new Date(start.getTime() + USE_NOTED_MS));
		receive({type: 'unknown'});
		receive({type: 'wheel', x: 10, y: 10, deltaX: 0, deltaY: 120, modifiers: 0});
		await settle();
		expect(used).toHaveBeenCalledTimes(2);
	});

	test('a use that couldn’t be noted is noted with the next input', async () => {
		tab('A', 'https://shop.example.com/');
		const {socket, receive} = fakeSocket();
		await view(socket, 'A');
		await settle();
		used.mockResolvedValueOnce(Err(ApiErr.dbError(new Error('The database blinked'))));

		receive({type: 'text', text: 'a'});
		await settle();
		receive({type: 'text', text: 'b'});
		await settle();
		expect(used).toHaveBeenCalledTimes(2);
	});
});

describe('the live view of a tab an agent drives', () => {
	const ASLEEP = 'The agent’s tab is asleep at “Your orders”, its browser closed. It opens again as the agent goes on in it.';

	// What the view does once the clock is moved on by its few seconds between checks.
	const nextCheck = async () => {
		jest.advanceTimersByTime(5_000);
		await settle();
	};

	test('shows its pictures and the sign-in popup the agent’s step opens, saying the agent drives it', async () => {
		const own = tab('A', 'https://shop.example.com/');
		const {socket, sent, state} = fakeSocket();
		await view(socket, 'A', 'agent');
		await settle();
		expect(controls(sent)).toEqual(['agent']);
		picture('A');
		expect(state.pictures).toBe(1);
		expect(sent).toContainEqual({type: 'viewport', width: 1280, height: 720});

		const popup = tab('P', 'https://accounts.example.org/oauth');
		emit(own, 'popup', objectOf(popup));
		await settle();
		expect(shown(sent).at(-1)).toBe('https://accounts.example.org/oauth');
		picture('P');
		expect(state.pictures).toBe(2);
	});

	test('puts nothing the person does into it, nor notes it as a use, which would keep it awake', async () => {
		tab('A', 'https://shop.example.com/');
		const {socket, receive} = fakeSocket();
		await view(socket, 'A', 'agent');
		await settle();

		receive(MOVE);
		receive({type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0});
		receive({type: 'text', text: 'dana@example.com'});
		receive({type: 'go', url: 'example.org'});
		await settle();
		expect(inputs).toEqual([]);
		expect(used).not.toHaveBeenCalled();
	});

	test('says who drives it as that changes, the person’s input going in only while they do', async () => {
		jest.useFakeTimers();
		shownNow = {kind: 'driven', by: 'agent'};
		tab('A', 'https://shop.example.com/');
		const {socket, sent, receive} = fakeSocket();
		await view(socket, 'A', 'agent');
		await settle();

		await nextCheck();
		expect(controls(sent)).toEqual(['agent']);

		shownNow = {kind: 'driven', by: 'person'};
		await nextCheck();
		expect(controls(sent)).toEqual(['agent', 'person']);
		receive(MOVE);
		receive({type: 'go', url: 'example.org'});
		await settle();
		expect(inputs).toEqual(['Input.dispatchMouseEvent', 'goto https://example.org/']);
		expect(used).toHaveBeenCalledTimes(1);

		shownNow = {kind: 'driven', by: 'agent'};
		await nextCheck();
		expect(controls(sent)).toEqual(['agent', 'person', 'agent']);
		receive(MOVE);
		await settle();
		expect(inputs).toHaveLength(2);
		expect(used).toHaveBeenCalledTimes(1);
	});

	test('ends once it is put to sleep or closed, saying so', async () => {
		jest.useFakeTimers();
		tab('A', 'https://shop.example.com/');
		const {socket, sent, state} = fakeSocket();
		await view(socket, 'A', 'agent');
		await settle();

		shownNow = {kind: 'ended', message: ASLEEP};
		await nextCheck();
		expect(sent.at(-1)).toEqual({type: 'ended', message: ASLEEP});
		expect(state.closed).toBe(true);
	});

	test('its browser closing as it is put to sleep or closed ends it saying why, not just that the browser closed', async () => {
		const own = tab('A', 'https://shop.example.com/');
		const asleep = fakeSocket();
		await view(asleep.socket, 'A', 'agent');
		await settle();
		shownNow = {kind: 'ended', message: ASLEEP};
		browserHandlers.get('disconnected')?.();
		await settle();
		expect(asleep.sent.at(-1)).toEqual({type: 'ended', message: ASLEEP});

		const closed = fakeSocket();
		await view(closed.socket, 'A', 'agent');
		await settle();
		shownNow = {kind: 'ended', message: 'The tab was closed.'};
		close(own);
		await settle();
		expect(closed.sent.at(-1)).toEqual({type: 'ended', message: 'The tab was closed.'});

		tab('B', 'https://shop.example.com/');
		const gone = fakeSocket();
		await view(gone.socket, 'B', 'agent');
		await settle();
		shownNow = {kind: 'driven', by: 'agent'};
		browserHandlers.get('disconnected')?.();
		await settle();
		expect(gone.sent.at(-1)).toEqual({type: 'ended', message: 'The browser was closed.'});
	});
});

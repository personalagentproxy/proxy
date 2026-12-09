import {afterEach, beforeEach, describe, expect, mock, setSystemTime, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import type {WebSocket} from 'ws';

/**
 * The live view of one tab, on a stand-in browser whose tabs open popups and close as a test says,
 * and a stand-in socket that keeps what it was sent: which page is shown, as the tab opens a
 * sign-in's popup and it closes, when the view ends, and how often what the person does is noted
 * as a use of the tab.
 */

type Handler = (value?: unknown) => void;

// A tab of the browser: its id and address, the tab that opened it, and its listeners.
type FakePage = {targetId: string; openerId: string | null; address: string; handlers: Map<string, Handler[]>};

const tabs: FakePage[] = [];
// Which tab each screencast was started on, in order.
const screencasts: string[] = [];

function emit(page: FakePage, event: string, value?: unknown) {
	for (const handler of page.handlers.get(event) ?? []) {
		handler(value);
	}
}

function pageObject(page: FakePage) {
	const frame = {url: () => page.address};
	return {
		url: () => page.address,
		mainFrame: () => frame,
		context: () => context,
		on: (event: string, handler: Handler) => void page.handlers.set(event, [...(page.handlers.get(event) ?? []), handler]),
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
				return {};
			},
			on: () => undefined,
			detach: async () => undefined,
		};
	},
};

const browser = {
	contexts: () => [context],
	close: async () => undefined,
	on: () => undefined,
	newBrowserCDPSession: async () => ({
		send: async () => ({targetInfos: tabs.map(({targetId, openerId, address}) => ({targetId, type: 'page', url: address, title: '', ...(openerId === null ? {} : {openerId})}))}),
		detach: async () => undefined,
	}),
};

mock.module('playwright-core', () => ({chromium: {connectOverCDP: async () => browser}}));

const {runLiveView, USE_NOTED_MS} = await import('./live-view');

// A socket that keeps the events sent as JSON, and whether it was closed; `receive` hands the view
// a message from the web app.
function fakeSocket() {
	const sent: unknown[] = [];
	const state = {closed: false};
	const listeners = new Map<string, Array<(data: unknown, isBinary: boolean) => void>>();
	const socket = {
		OPEN: 1,
		CONNECTING: 0,
		get readyState() {
			return state.closed ? 3 : 1;
		},
		send: (data: unknown) => {
			if (typeof data === 'string') {
				sent.push(JSON.parse(data));
			}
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

function tab(targetId: string, address: string, openerId: string | null = null): FakePage {
	const page: FakePage = {targetId, openerId, address, handlers: new Map()};
	tabs.push(page);
	return page;
}

function close(page: FakePage) {
	tabs.splice(tabs.indexOf(page), 1);
	emit(page, 'close');
}

// The pages the view said it showed, by address.
const shown = (sent: unknown[]) => sent.flatMap((event) => (typeof event === 'object' && event !== null && 'type' in event && event.type === 'page' && 'url' in event ? [event.url] : []));

const settle = () => Bun.sleep(5);

// Each use of the tab the view noted.
const used = mock(async (): Promise<Result<void, ApiError>> => Ok(undefined));

function view(socket: WebSocket, targetId: string) {
	return runLiveView(socket, {cdpUrl: 'wss://browsers.test/b1', targetId, ended: async () => Ok(null), used, describe: {}});
}

beforeEach(() => {
	tabs.length = 0;
	screencasts.length = 0;
	objects.clear();
	used.mockClear();
});

afterEach(() => {
	setSystemTime();
});

describe('the live view of a tab', () => {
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

		const popup = tab('P', 'https://accounts.example.org/oauth', 'A');
		emit(own, 'popup', objectOf(popup));
		await settle();
		expect(shown(sent)).toEqual(['https://shop.example.com/', 'https://accounts.example.org/oauth']);
		expect(screencasts).toEqual(['A', 'P']);

		close(popup);
		await settle();
		expect(shown(sent).at(-1)).toBe('https://shop.example.com/');
		expect(screencasts).toEqual(['A', 'P', 'A']);
	});

	test('shows the popups the tab opened that are open as it starts, as after the socket was opened again', async () => {
		tab('A', 'https://shop.example.com/');
		tab('P', 'https://accounts.example.org/oauth', 'A');
		tab('Q', 'https://accounts.example.org/2fa', 'P');
		tab('Z', 'https://elsewhere.example.net/', 'B');
		const {socket, sent} = fakeSocket();
		await view(socket, 'A');
		await settle();

		expect(shown(sent)).toEqual(['https://accounts.example.org/2fa']);
	});

	test('ends once the tab closes, saying so', async () => {
		const own = tab('A', 'https://shop.example.com/');
		const {socket, sent, state} = fakeSocket();
		await view(socket, 'A');
		await settle();

		close(own);
		await settle();
		expect(sent.at(-1)).toEqual({type: 'ended', message: 'The tab was closed.'});
		expect(state.closed).toBe(true);
	});

	test('of a tab the browser no longer has, ends at once, saying so', async () => {
		tab('B', 'https://shop.example.com/');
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
		expect(used).toHaveBeenCalledTimes(1);

		setSystemTime(new Date(start.getTime() + USE_NOTED_MS - 1));
		receive({type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0});
		expect(used).toHaveBeenCalledTimes(1);

		setSystemTime(new Date(start.getTime() + USE_NOTED_MS));
		receive({type: 'unknown'});
		receive({type: 'wheel', x: 10, y: 10, deltaX: 0, deltaY: 120, modifiers: 0});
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
		expect(used).toHaveBeenCalledTimes(2);
	});
});

/// <reference types="bun" />

import {afterEach, beforeEach, describe, expect, mock, test} from 'bun:test';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {TooltipProvider} from '@proxy/ui/components/tooltip';
import type {LiveViewController, LiveViewEvent, LiveViewInput} from '@proxy/contracts/live-view';
import {LiveView} from '@/components/live-view';

// A socket standing in for the api's: what the view sent, and the api's side to answer it from.
class FakeSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	static opened: FakeSocket[] = [];

	readyState = FakeSocket.CONNECTING;
	binaryType = 'blob';
	sent: LiveViewInput[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((message: {data: string}) => void) | null = null;
	onclose: (() => void) | null = null;

	readonly url: string;

	constructor(url: string) {
		this.url = url;
		FakeSocket.opened.push(this);
	}

	send(data: string) {
		this.sent.push(JSON.parse(data) as LiveViewInput);
	}

	close() {
		this.readyState = FakeSocket.CLOSED;
	}

	// The api's side.
	open() {
		this.readyState = FakeSocket.OPEN;
		this.onopen?.();
	}

	say(event: LiveViewEvent) {
		this.onmessage?.({data: JSON.stringify(event)});
	}
}

const realWebSocket = globalThis.WebSocket;

beforeEach(() => {
	FakeSocket.opened = [];
	Object.assign(globalThis, {WebSocket: FakeSocket});
});

afterEach(() => {
	cleanup();
	Object.assign(globalThis, {WebSocket: realWebSocket});
});

// The view, open, the api having said who drives the tab: the person, unless a test says otherwise.
function renderView(
	onEnded = () => {},
	by: LiveViewController | null = 'person',
	{
		onControl,
		onWatchedPress,
	}: {onControl?: (by: LiveViewController) => void; onWatchedPress?: () => void} = {},
) {
	render(
		<TooltipProvider>
			<LiveView
				org="acme"
				connectionId="conn-1"
				tabId="tab-1"
				title="A browser open on shop.example.com"
				onEnded={onEnded}
				onControl={onControl}
				onWatchedPress={onWatchedPress}
			/>
		</TooltipProvider>,
	);
	const socket = FakeSocket.opened[0];
	if (socket === undefined) {
		throw new Error('The view opened no socket');
	}
	act(() => socket.open());
	if (by !== null) {
		act(() => socket.say({type: 'control', by}));
	}
	return socket;
}

// A click on the view, at its middle, however large it is drawn.
function click() {
	const view = screen.getByRole('img', {name: 'A browser open on shop.example.com'});
	view.getBoundingClientRect = () => new DOMRect(0, 0, 640, 360);
	view.setPointerCapture = () => {};
	fireEvent.pointerDown(view, {button: 0, buttons: 1, clientX: 320, clientY: 180, pointerId: 1});
	fireEvent.pointerUp(view, {button: 0, buttons: 0, clientX: 320, clientY: 180, pointerId: 1});
	fireEvent.wheel(view, {deltaY: 120, clientX: 320, clientY: 180});
}

describe('a browser profile’s live view', () => {
	test('opens the connection’s socket, and shows the address of the page the browser is on', () => {
		const socket = renderView();
		expect(socket.url).toBe(
			'ws://localhost/api/orgs/acme/connections/conn-1/browser/tabs/tab-1/live',
		);
		act(() => socket.say({type: 'page', url: 'https://shop.example.com/login'}));
		expect((screen.getByLabelText('Address') as HTMLInputElement).value).toBe(
			'https://shop.example.com/login',
		);
	});

	test('sends a click at the browser’s pixels, however large the view is drawn', () => {
		const socket = renderView();
		act(() => socket.say({type: 'viewport', width: 1280, height: 720}));
		const view = screen.getByRole('img', {name: 'A browser open on shop.example.com'});
		view.getBoundingClientRect = () => new DOMRect(10, 20, 640, 360);
		view.setPointerCapture = () => {};
		fireEvent.pointerDown(view, {button: 0, buttons: 1, clientX: 110, clientY: 70, pointerId: 1});
		fireEvent.pointerUp(view, {button: 0, buttons: 0, clientX: 110, clientY: 70, pointerId: 1});
		expect(socket.sent).toEqual([
			{
				type: 'mouse',
				action: 'down',
				x: 200,
				y: 100,
				button: 'left',
				buttons: 1,
				clicks: 1,
				modifiers: 0,
			},
			{
				type: 'mouse',
				action: 'up',
				x: 200,
				y: 100,
				button: 'left',
				buttons: 0,
				clicks: 1,
				modifiers: 0,
			},
		]);
	});

	test('types what keys type, sends the rest as keys, Command as Control, and pastes whole', () => {
		const socket = renderView();
		const keys = screen.getByLabelText('Type into the browser');
		fireEvent.keyDown(keys, {key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true});
		fireEvent.keyDown(keys, {key: 'Enter', code: 'Enter', keyCode: 13});
		fireEvent.keyDown(keys, {key: 'Backspace', code: 'Backspace', keyCode: 8});
		fireEvent.keyDown(keys, {key: 'a', code: 'KeyA', keyCode: 65, metaKey: true});
		// Command-V is the paste that follows, not a key.
		fireEvent.keyDown(keys, {key: 'v', code: 'KeyV', keyCode: 86, metaKey: true});
		fireEvent.paste(keys, {clipboardData: {getData: () => 'hunter2'}});
		expect(socket.sent).toEqual([
			{type: 'key', action: 'down', key: 'A', code: 'KeyA', keyCode: 65, text: 'A', modifiers: 8},
			{
				type: 'key',
				action: 'down',
				key: 'Enter',
				code: 'Enter',
				keyCode: 13,
				text: '\r',
				modifiers: 0,
			},
			{type: 'key', action: 'down', key: 'Backspace', code: 'Backspace', keyCode: 8, modifiers: 0},
			{type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2},
			{type: 'text', text: 'hunter2'},
		]);
	});

	test('goes to an address typed into its address bar, and back', () => {
		const socket = renderView();
		const address = screen.getByLabelText('Address');
		fireEvent.change(address, {target: {value: 'shop.example.com/orders'}});
		fireEvent.submit(address);
		fireEvent.click(screen.getByRole('button', {name: 'Back'}));
		expect(socket.sent).toEqual([
			{type: 'go', url: 'shop.example.com/orders'},
			{type: 'history', action: 'back'},
		]);
	});

	test('says why it ended, and has the page look at the browser again', () => {
		const onEnded = mock(() => {});
		const socket = renderView(onEnded);
		act(() => socket.say({type: 'ended', message: 'The agent has the browser again.'}));
		expect(screen.getByText('The agent has the browser again.')).toBeDefined();
		expect(onEnded).toHaveBeenCalledTimes(1);
		act(() => socket.onclose?.());
		expect(FakeSocket.opened).toHaveLength(1);
	});

	test('of a tab an agent drives is only watched: it sends nothing the person does, and tells a press', () => {
		const onControl = mock((_by: LiveViewController) => {});
		const onWatchedPress = mock(() => {});
		const socket = renderView(() => {}, 'agent', {onControl, onWatchedPress});
		expect(onControl.mock.calls).toEqual([['agent']]);
		act(() => socket.say({type: 'page', url: 'https://shop.example.com/cart'}));
		const address = screen.getByLabelText('Address') as HTMLInputElement;
		expect(address.value).toBe('https://shop.example.com/cart');
		expect(address.disabled).toBe(true);
		expect((screen.getByRole('button', {name: 'Back'}) as HTMLButtonElement).disabled).toBe(true);
		expect(screen.queryByLabelText('Type into the browser')).toBeNull();

		click();
		fireEvent.submit(address);
		expect(socket.sent).toEqual([]);
		expect(onWatchedPress).toHaveBeenCalledTimes(1);
	});

	test('is watched until the api says the tab is the person’s, and again once it is an agent’s', () => {
		const onControl = mock((_by: LiveViewController) => {});
		const socket = renderView(() => {}, null, {onControl});
		click();
		expect(socket.sent).toEqual([]);
		expect(screen.queryByLabelText('Type into the browser')).toBeNull();

		act(() => socket.say({type: 'control', by: 'person'}));
		click();
		expect(socket.sent.map((input) => input.type)).toEqual(['mouse', 'mouse']);
		expect(screen.getByLabelText('Type into the browser')).toBeDefined();

		act(() => socket.say({type: 'control', by: 'agent'}));
		click();
		expect(socket.sent).toHaveLength(2);
		expect(screen.queryByLabelText('Type into the browser')).toBeNull();
		expect(onControl.mock.calls).toEqual([['person'], ['agent']]);
	});

	test('says it is connecting, and reconnecting once a socket that opened is lost', () => {
		render(
			<TooltipProvider>
				<LiveView
					org="acme"
					connectionId="conn-1"
					tabId="tab-1"
					title="A browser open on shop.example.com"
					onEnded={() => {}}
				/>
			</TooltipProvider>,
		);
		expect(screen.getByText('Connecting to the browser…')).toBeDefined();
		const socket = FakeSocket.opened[0];
		act(() => socket?.open());
		expect(screen.queryByText('Connecting to the browser…')).toBeNull();
		act(() => socket?.onclose?.());
		expect(screen.getByText('Reconnecting to the browser…')).toBeDefined();
	});
});

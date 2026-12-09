import type {IncomingMessage} from 'node:http';
import net from 'node:net';

import {afterAll, afterEach, describe, expect, test} from 'bun:test';
import {Err, Ok} from 'ts-results-es';
import {type RawData, WebSocket, WebSocketServer} from 'ws';
import {
	decodeFrame,
	EGRESS_CLOSE,
	EGRESS_MAX_STREAMS,
	type EgressFrame,
	type EgressLink,
	encodeFrame,
	type ResetReason,
} from '@proxy/contracts/egress';

import {createController} from './controller';
import {type Link, openLink} from './link';
import {type CheckTarget, createPolicy} from './policy';

// The link against a stand-in relay, a WebSocket server here, and a stand-in for the web, an echo
// server on this computer, which the policy's stand-in lets `echo.example` reach: everything else
// goes through the real policy, with a resolver that answers from a table.

const echo = net.createServer((socket) => socket.pipe(socket));
await new Promise<void>((ready) => echo.listen(0, '127.0.0.1', ready));
const echoPort = (echo.address() as net.AddressInfo).port;

const realPolicy = createPolicy({
	lookup: async (host) => (host === 'lan.example' ? ['192.168.1.20'] : ['93.184.215.14']),
	own: () => new Set(),
});
const check: CheckTarget = async (host, port) => {
	if (host === 'echo.example') {
		return port === 443 ? Ok('127.0.0.1') : Err('port');
	}
	// Checked, but never answered: the stream waits.
	if (host === 'slow.example') {
		return new Promise(() => undefined);
	}
	return realPolicy(host, port);
};
const dial = (address: string) => net.connect({host: address, port: echoPort});

type Attached = {ws: WebSocket; request: IncomingMessage; frames: EgressFrame[]};

// A relay that greets each link and keeps what it was sent.
const relay = new WebSocketServer({port: 0});
const links: Attached[] = [];
const waiters: Array<(attached: Attached) => void> = [];
relay.on('connection', (ws, request) => {
	const attached: Attached = {ws, request, frames: []};
	ws.on('message', (data: RawData) => {
		const frame = decodeFrame(new Uint8Array(data as Buffer));
		if (frame !== null) {
			attached.frames.push(frame);
		}
	});
	if (request.headers.authorization === 'Bearer refused') {
		ws.close(EGRESS_CLOSE.unauthorized);
		return;
	}
	ws.send(JSON.stringify({type: 'attached', deviceId: 'd1', pingSeconds: 20}));
	links.push(attached);
	waiters.shift()?.(attached);
});
const relayUrl = `ws://127.0.0.1:${(relay.address() as net.AddressInfo).port}/link`;

function nextLink(): Promise<Attached> {
	return new Promise((found) => waiters.push(found));
}

async function until<T>(read: () => T | undefined, ms = 2_000): Promise<T> {
	const ends = Date.now() + ms;
	while (Date.now() < ends) {
		const value = read();
		if (value !== undefined) {
			return value;
		}
		await Bun.sleep(5);
	}
	throw new Error('Waited too long');
}

const opened: Link[] = [];

function attach(): Promise<Attached> {
	const next = nextLink();
	opened.push(
		openLink(
			{url: relayUrl, token: 'good', deviceName: 'Danas MacBook Pro', attach: 'claim', check, dial},
			{attached: () => undefined, ended: () => undefined},
		),
	);
	return next;
}

afterEach(() => {
	for (const link of opened.splice(0)) {
		link.close();
	}
	links.splice(0);
});

afterAll(() => {
	relay.close();
	echo.close();
});

describe('openLink', () => {
	test('attaches with the token, the computer’s name and how it attaches', async () => {
		const {request} = await attach();
		expect(request.headers.authorization).toBe('Bearer good');
		expect(request.headers['x-egress-device-name']).toBe('Danas%20MacBook%20Pro');
		expect(request.headers['x-egress-attach']).toBe('claim');
	});

	test('opens a stream, carries its bytes both ways, and ends it', async () => {
		const relayed = await attach();
		relayed.ws.send(encodeFrame({kind: 'open', stream: 1, host: 'echo.example', port: 443}));
		await until(() =>
			relayed.frames.find((frame) => frame.kind === 'opened' && frame.stream === 1),
		);

		relayed.ws.send(
			encodeFrame({kind: 'data', stream: 1, data: new TextEncoder().encode('hello')}),
		);
		const back = await until(() => relayed.frames.find((frame) => frame.kind === 'data'));
		expect(back.kind === 'data' && new TextDecoder().decode(back.data)).toBe('hello');

		relayed.ws.send(encodeFrame({kind: 'end', stream: 1}));
		await until(() => relayed.frames.find((frame) => frame.kind === 'end' && frame.stream === 1));
	});

	test('sends bytes the relay sent before the connection was up, as an http:// request’s are', async () => {
		const relayed = await attach();
		relayed.ws.send(encodeFrame({kind: 'open', stream: 2, host: 'echo.example', port: 443}));
		relayed.ws.send(
			encodeFrame({kind: 'data', stream: 2, data: new TextEncoder().encode('early')}),
		);
		const back = await until(() => relayed.frames.find((frame) => frame.kind === 'data'));
		expect(back.kind === 'data' && new TextDecoder().decode(back.data)).toBe('early');
	});

	test.each<[string, string, number, ResetReason]>([
		['a private address', '10.0.0.1', 443, 'forbidden'],
		['a name resolving to the network the computer is on', 'lan.example', 443, 'forbidden'],
		['cloud metadata', '169.254.169.254', 80, 'forbidden'],
		['a port not the web’s', 'example.com', 22, 'port'],
		['an IPv6 address', '::1', 443, 'forbidden'],
	])('refuses %s with its reason', async (_what, host, port, reason) => {
		const relayed = await attach();
		relayed.ws.send(encodeFrame({kind: 'open', stream: 3, host, port}));
		expect(await until(() => relayed.frames.find((frame) => frame.kind === 'reset'))).toEqual({
			kind: 'reset',
			stream: 3,
			reason,
		});
		expect(relayed.frames.some((frame) => frame.kind === 'opened')).toBe(false);
	});

	test('resets a stream beyond the most a link carries at once', async () => {
		const relayed = await attach();
		for (let stream = 1; stream <= EGRESS_MAX_STREAMS + 1; stream += 1) {
			relayed.ws.send(encodeFrame({kind: 'open', stream, host: 'slow.example', port: 443}));
		}
		expect(await until(() => relayed.frames.find((frame) => frame.kind === 'reset'))).toEqual({
			kind: 'reset',
			stream: EGRESS_MAX_STREAMS + 1,
			reason: 'limit',
		});
	});

	test('a stream the relay resets is closed on the computer too', async () => {
		const relayed = await attach();
		relayed.ws.send(encodeFrame({kind: 'open', stream: 4, host: 'echo.example', port: 443}));
		await until(() => relayed.frames.find((frame) => frame.kind === 'opened'));
		relayed.ws.send(encodeFrame({kind: 'reset', stream: 4, reason: 'error'}));
		relayed.ws.send(encodeFrame({kind: 'data', stream: 4, data: new TextEncoder().encode('late')}));
		await Bun.sleep(50);
		expect(relayed.frames.filter((frame) => frame.kind === 'data')).toEqual([]);
	});

	test('counts what it did, and nothing of where', async () => {
		const relayed = await attach();
		relayed.ws.send(encodeFrame({kind: 'open', stream: 5, host: 'echo.example', port: 443}));
		relayed.ws.send(encodeFrame({kind: 'open', stream: 6, host: '10.0.0.1', port: 443}));
		await until(() => relayed.frames.find((frame) => frame.kind === 'opened'));
		await until(() => relayed.frames.find((frame) => frame.kind === 'reset'));
		expect(opened.at(-1)?.counts()).toEqual({
			opened: 1,
			refused: {forbidden: 1},
			bytesUp: 0,
			bytesDown: 0,
		});
	});
});

describe('createController', () => {
	const device = {id: '7d4c1f0a-8a3e-4b8e-9b0c-2f1e3d4c5b6a', name: 'Danas MacBook Pro'};

	function controllerWith(tokens: string[]) {
		const asked: string[] = [];
		const states: string[] = [];
		const controller = createController({
			device,
			enabled: false,
			fetchLink: async () => {
				const token = tokens.shift() ?? 'good';
				asked.push(token);
				const link: EgressLink = {offered: true, url: relayUrl, token};
				return Ok(link);
			},
			openLink: (options, events) => openLink({...options, check, dial}, events),
			onStatus: (status) => states.push(status.state),
			waits: {retry: () => 10},
		});
		return {controller, asked, states};
	}

	test('nothing attaches until the person turns it on; turned on, it claims the computer and is online', async () => {
		const {controller, states} = controllerWith([]);
		expect(controller.status()).toEqual({enabled: false, state: 'off', device});
		const next = nextLink();
		controller.setEnabled(true);
		const {request} = await next;
		expect(request.headers['x-egress-attach']).toBe('claim');
		await until(() => (controller.status().state === 'online' ? true : undefined));
		expect(states).toEqual(['connecting', 'online']);
		controller.setEnabled(false);
		expect(controller.status().state).toBe('off');
	});

	test('a link that drops is resumed, not claimed', async () => {
		const {controller} = controllerWith([]);
		const first = nextLink();
		controller.setEnabled(true);
		const dropped = await first;
		const second = nextLink();
		dropped.ws.terminate();
		const {request} = await second;
		expect(request.headers['x-egress-attach']).toBe('resume');
		controller.stop();
	});

	test('a refused token is asked for again at once, and the link attached with the new one', async () => {
		const {controller, asked} = controllerWith(['refused', 'fresh']);
		const next = nextLink();
		controller.setEnabled(true);
		const {request} = await next;
		expect(asked).toEqual(['refused', 'fresh']);
		expect(request.headers.authorization).toBe('Bearer fresh');
		expect(request.headers['x-egress-attach']).toBe('resume');
		controller.stop();
	});

	test('a link replaced by another of this computer’s isn’t taken back', async () => {
		const {controller, asked} = controllerWith([]);
		const next = nextLink();
		controller.setEnabled(true);
		const relayed = await next;
		relayed.ws.close(EGRESS_CLOSE.replaced);
		await Bun.sleep(100);
		expect(asked).toHaveLength(1);
		expect(links).toHaveLength(1);
		controller.stop();
	});

	test('a signed-out app says so, and attaches once signed in', async () => {
		const states: string[] = [];
		let signedIn = false;
		const controller = createController({
			device,
			enabled: true,
			fetchLink: async () =>
				signedIn ? Ok({offered: true, url: relayUrl, token: 'good'}) : Err('signed_out'),
			openLink: (options, events) => openLink({...options, check, dial}, events),
			onStatus: (status) => states.push(status.state),
		});
		await until(() => (controller.status().state === 'signed_out' ? true : undefined));
		signedIn = true;
		const next = nextLink();
		controller.signedIn();
		await next;
		await until(() => (controller.status().state === 'online' ? true : undefined));
		expect(states).toEqual(['signed_out', 'connecting', 'online']);
		controller.stop();
	});

	test('a server that offers no browsing from computers is unavailable', async () => {
		const controller = createController({
			device,
			enabled: true,
			fetchLink: async () => Ok({offered: false}),
			openLink: (options, events) => openLink({...options, check, dial}, events),
			onStatus: () => undefined,
		});
		await until(() => (controller.status().state === 'unavailable' ? true : undefined));
		controller.stop();
	});
});

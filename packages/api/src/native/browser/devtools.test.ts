import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok} from 'ts-results-es';

import {ApiErr} from '@proxy/utils';

import type {AgentBlob, BlobFile} from '../../blobs/blobs';

/**
 * A tab's developer tools on a stand-in DevTools session: it records each command sent, answers
 * from what a test gives it, sends the events a command sets off, as the browser does, and refuses
 * a command the browser doesn't know in its words. Blobs are kept in memory, by what was saved.
 */

mock.module('../../blobs/blobs', () => ({blobLines: (blob: AgentBlob) => [`Blob: ${blob.id}`, `Name: ${blob.name}`]}));

const {DEFAULT_EVENTS, runCommand, runDownload, runScript} = await import('./devtools');
type DevtoolsSession = import('./devtools').DevtoolsSession;
type Json = import('./devtools').Json;
type Watch = import('./devtools').Watch;

type Emitted = {method: string; params: object};

let sent: string[] = [];
let detached = false;
// What each command answers, by its name; one with none answers nothing, one throwing is refused.
let answers: Record<string, (params: Record<string, Json>) => object> = {};
// The events each command sets off.
let sets: Record<string, Emitted[]> = {};
let saved: Array<{file: BlobFile; text: string; bytes: number[]}> = [];

function fakeSession(): DevtoolsSession {
	const listeners = new Map<string, Array<(params: object) => void>>();
	return {
		send: async (method, params = {}) => {
			sent.push(method);
			const answer = answers[method];
			const result = answer === undefined ? {} : answer(params);
			for (const event of sets[method] ?? []) {
				for (const listener of listeners.get(event.method) ?? []) {
					listener(event.params);
				}
			}
			return result;
		},
		on: (event, listener) => {
			listeners.set(event, [...(listeners.get(event) ?? []), listener]);
		},
		detach: async () => {
			detached = true;
		},
	};
}

// A blob of what the stream gives; with `refuse`, one refused once it has read so much, as one larger than a blob may be.
let refuseAfter: number | null = null;
async function store(file: BlobFile, body: ReadableStream<Uint8Array>) {
	const reader = body.getReader();
	const chunks: number[] = [];
	for (;;) {
		const {done, value} = await reader.read();
		if (done) {
			break;
		}
		chunks.push(...value);
		if (refuseAfter !== null && chunks.length > refuseAfter) {
			await reader.cancel();
			return Err(ApiErr.validationError('The file is larger than 100 MB, the most a file may be.'));
		}
	}
	const bytes = new Uint8Array(chunks);
	saved.push({file, text: new TextDecoder().decode(bytes), bytes: [...bytes]});
	const blob: AgentBlob = {
		id: `blob-${saved.length}`,
		orgId: 'org-1',
		backendId: 'memory',
		key: 'k',
		size: bytes.length,
		sha256: '',
		agentId: 'agent-1',
		name: file.name,
		type: file.type,
		createdAt: new Date(),
	};
	return Ok(blob);
}

const NO_WATCH = {watch: null, save: null};
const command = (method: string, params: Record<string, Json> = {}) => ({method, params, ...NO_WATCH});
const watching = (watch: Partial<Watch>): Watch => ({events: DEFAULT_EVENTS, ms: 0, bodies: null, ...watch});

beforeEach(() => {
	sent = [];
	detached = false;
	answers = {};
	sets = {};
	saved = [];
	refuseAfter = null;
});

describe('a command', () => {
	test('is sent with its domain enabled first, DOM before CSS, and answers as JSON, the session closed after', async () => {
		answers['CSS.getComputedStyleForNode'] = () => ({computedStyle: [{name: 'color', value: 'red'}]});

		const answer = (await runCommand(fakeSession(), command('CSS.getComputedStyleForNode', {nodeId: 4}), store)).unwrap();

		expect(sent).toEqual(['DOM.enable', 'CSS.enable', 'CSS.getComputedStyleForNode']);
		expect(answer).toStartWith('CSS.getComputedStyleForNode answered:\n{');
		expect(answer).toContain('"value": "red"');
		expect(detached).toBe(true);
	});

	test('enabling or disabling a domain is sent as it is, and an empty answer says so', async () => {
		expect((await runCommand(fakeSession(), command('Network.enable'), store)).unwrap()).toBe('Network.enable answered with nothing.');
		expect(sent).toEqual(['Network.enable']);
	});

	test('one the browser refuses says so in its words, without Playwright’s or the protocol’s names for it', async () => {
		answers['Network.nope'] = () => {
			throw new Error("cdpSession.send: Protocol error (Network.nope): 'Network.nope' wasn't found\nCall log: …");
		};

		const refused = (await runCommand(fakeSession(), command('Network.nope'), store)).unwrapErr();

		expect(refused).toMatchObject({kind: 'validation_error', message: "Network.nope failed: 'Network.nope' wasn't found"});
		expect(detached).toBe(true);
	});

	test('an answer longer than is shown is a blob, whole, with its first lines written', async () => {
		const nodes = Array.from({length: 3_000}, (_, index) => ({nodeId: index, nodeName: 'DIV'}));
		answers['DOM.getDocument'] = () => ({root: {children: nodes}});

		const answer = (await runCommand(fakeSession(), command('DOM.getDocument', {depth: -1}), store)).unwrap();

		expect(saved).toHaveLength(1);
		expect(saved[0]?.file).toEqual({name: 'DOM.getDocument.json', type: 'application/json'});
		expect(JSON.parse(saved[0]?.text ?? '')).toEqual({root: {children: nodes}});
		expect(answer).toContain('all of it is in this blob');
		expect(answer).toContain('Blob: blob-1');
		expect(answer.length).toBeLessThan(31_000);
	});
});

describe('saving a string of the answer', () => {
	test('keeps base64 as its bytes, and text where the answer says beside it that it isn’t base64', async () => {
		answers['Page.getResourceContent'] = (params) =>
			params.url === 'https://shop.example.com/logo.png' ? {content: 'iVBORw==', base64Encoded: true} : {content: 'body { color: red }', base64Encoded: false};

		const image = (
			await runCommand(fakeSession(), {...command('Page.getResourceContent', {frameId: 'F', url: 'https://shop.example.com/logo.png'}), save: {field: 'content', name: 'logo.png'}}, store)
		).unwrap();
		(await runCommand(fakeSession(), {...command('Page.getResourceContent', {frameId: 'F', url: 'https://shop.example.com/site.css'}), save: {field: 'content', name: null}}, store)).unwrap();

		expect(image).toContain('Saved content as a blob');
		expect(saved.map(({file, bytes, text}) => ({file, bytes: bytes.length, text}))).toEqual([
			{file: {name: 'logo.png', type: null}, bytes: 4, text: new TextDecoder().decode(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))},
			{file: {name: 'Page.getResourceContent content', type: null}, bytes: 19, text: 'body { color: red }'},
		]);
	});

	test('a field that is no string is refused, naming the field', async () => {
		answers['Page.captureScreenshot'] = () => ({data: 'iVBORw=='});

		const refused = (await runCommand(fakeSession(), {...command('Page.captureScreenshot'), save: {field: 'image', name: null}}, store)).unwrapErr();

		expect(refused).toMatchObject({kind: 'validation_error', message: expect.stringContaining('no string at image')});
		expect(saved).toEqual([]);
	});
});

describe('watching', () => {
	test('records the events asked for as they came, those enabling a domain sends again first, with how many of each', async () => {
		sets['Runtime.enable'] = [{method: 'Runtime.consoleAPICalled', params: {type: 'error', args: [{type: 'string', value: 'boom'}]}}];
		sets['Page.reload'] = [
			{method: 'Network.requestWillBeSent', params: {requestId: '1', request: {url: 'https://shop.example.com/', headers: {cookie: 'sid=abc'}}}},
			{method: 'Network.requestWillBeSent', params: {requestId: '2', request: {url: 'https://shop.example.com/api/orders'}}},
			{method: 'Page.frameNavigated', params: {}},
		];

		const answer = (await runCommand(fakeSession(), {...command('Page.reload'), watch: watching({})}, store)).unwrap();

		expect(sent).toEqual(['Network.enable', 'Runtime.enable', 'Log.enable', 'Page.enable', 'Page.reload']);
		expect(answer.split('\n')).toEqual([
			'Page.reload answered with nothing.',
			'Watched for 0 seconds: 3 events (Network.requestWillBeSent ×2, Runtime.consoleAPICalled ×1), one JSON object a line, as they came.',
			'{"method":"Runtime.consoleAPICalled","params":{"type":"error","args":[{"type":"string","value":"boom"}]}}',
			'{"method":"Network.requestWillBeSent","params":{"requestId":"1","request":{"url":"https://shop.example.com/","headers":{"cookie":"sid=abc"}}}}',
			'{"method":"Network.requestWillBeSent","params":{"requestId":"2","request":{"url":"https://shop.example.com/api/orders"}}}',
		]);
	});

	test('with no method, only watches, and says where nothing came', async () => {
		const answer = (await runCommand(fakeSession(), {method: null, params: {}, watch: watching({events: ['Page.frameNavigated'], ms: 0}), save: null}, store)).unwrap();

		expect(sent).toEqual(['Page.enable']);
		expect(answer).toBe('Watched for 0 seconds: none of Page.frameNavigated came.');
	});

	test('saves the bodies of the responses whose address holds what is asked, as each finishes loading', async () => {
		const response = (requestId: string, url: string, mimeType: string) => ({method: 'Network.responseReceived', params: {requestId, response: {url, mimeType}}});
		const finished = (requestId: string) => ({method: 'Network.loadingFinished', params: {requestId}});
		sets['Runtime.evaluate'] = [
			response('1', 'https://shop.example.com/api/orders?page=2', 'application/json'),
			response('2', 'https://shop.example.com/logo.png', 'image/png'),
			response('3', 'https://shop.example.com/api/gone', 'application/json'),
			finished('1'),
			finished('2'),
			finished('3'),
		];
		answers['Runtime.evaluate'] = () => ({result: {type: 'string', value: 'clicked'}});
		answers['Network.getResponseBody'] = (params) => {
			if (params.requestId === '3') {
				throw new Error('send: Protocol error (Network.getResponseBody): No resource with given identifier found');
			}
			return {body: '{"orders":[]}', base64Encoded: false};
		};

		const answer = (
			await runScript(fakeSession(), "document.querySelector('button').click(); 'clicked'", {watch: watching({events: ['Network.responseReceived'], bodies: '/api/'}), save: null}, store)
		).unwrap();

		expect(saved.map(({file, text}) => ({file, text}))).toEqual([{file: {name: 'orders', type: 'application/json'}, text: '{"orders":[]}'}]);
		expect(answer).toContain('- https://shop.example.com/api/orders?page=2: Blob: blob-1, Name: orders');
		expect(answer).toContain('- https://shop.example.com/api/gone: not saved, Network.getResponseBody failed: No resource with given identifier found');
		expect(answer).not.toContain('logo.png:');
	});

	test('more events than are shown are a blob, whole', async () => {
		sets['Page.reload'] = Array.from({length: 400}, (_, index) => ({
			method: 'Network.requestWillBeSent',
			params: {requestId: String(index), request: {url: `https://shop.example.com/${'x'.repeat(100)}/${index}`}},
		}));

		const answer = (await runCommand(fakeSession(), {...command('Page.reload'), watch: watching({events: ['Network.requestWillBeSent']})}, store)).unwrap();

		expect(saved[0]?.file).toEqual({name: 'events.ndjson', type: 'application/x-ndjson'});
		expect(saved[0]?.text.split('\n')).toHaveLength(400);
		expect(answer).toContain('400 events (Network.requestWillBeSent ×400)');
		expect(answer).toContain('all of it is in this blob');
	});
});

describe('a script', () => {
	const run = async (value: object, save: {name: string | null} | null = null) => {
		answers['Runtime.evaluate'] = () => value;
		return runScript(fakeSession(), 'script', {watch: null, save: save === null ? null : {field: '', ...save}}, store);
	};

	test('runs as the console runs one, awaited, as a gesture, and answers a string as it is and anything else as JSON', async () => {
		let asked: Record<string, Json> = {};
		answers['Runtime.evaluate'] = (params) => {
			asked = params;
			return {result: {type: 'string', value: '<h1>Orders</h1>'}};
		};
		const string = (await runScript(fakeSession(), 'document.body.innerHTML', NO_WATCH, store)).unwrap();

		expect(asked).toEqual({expression: 'document.body.innerHTML', awaitPromise: true, returnByValue: true, replMode: true, userGesture: true, generatePreview: false});
		expect(string).toBe('The script answered a string of 15 characters:\n<h1>Orders</h1>');
		expect((await run({result: {type: 'object', value: {orders: [1, 2]}}})).unwrap()).toBe('The script answered:\n{\n "orders": [\n  1,\n  2\n ]\n}');
		expect((await run({result: {type: 'undefined'}})).unwrap()).toBe('The script answered nothing (undefined).');
		expect((await run({result: {type: 'number', unserializableValue: 'NaN'}})).unwrap()).toBe('The script answered NaN.');
	});

	test('that throws says so, with its stack', async () => {
		const threw = await run({
			result: {type: 'object'},
			exceptionDetails: {text: 'Uncaught', exception: {description: "TypeError: Cannot read properties of null (reading 'x')\n    at <anonymous>:1:6"}},
		});

		expect(threw.unwrap()).toBe("The script threw: TypeError: Cannot read properties of null (reading 'x')\n    at <anonymous>:1:6");
	});

	test('saves a data: URL it answers as its bytes, of its type, and text as text, without writing it out', async () => {
		const image = (await run({result: {type: 'string', value: 'data:image/png;base64,iVBORw=='}}, {name: 'logo.png'})).unwrap();
		(await run({result: {type: 'string', value: 'id,total\n1,20'}}, {name: null})).unwrap();

		expect(image).toBe(
			['The script answered a string of 30 characters.', 'Saved the data: URL’s bytes as a blob, a file passed between tools for a day:', 'Blob: blob-1', 'Name: logo.png'].join('\n'),
		);
		expect(saved.map(({file, bytes}) => ({file, bytes: bytes.length}))).toEqual([
			{file: {name: 'logo.png', type: 'image/png'}, bytes: 4},
			{file: {name: 'Script answer', type: 'text/plain'}, bytes: 13},
		]);
	});

	test('saving an answer that is no string is refused', async () => {
		expect((await run({result: {type: 'object', value: {}}}, {name: null})).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('save keeps a string')});
	});
});

describe('downloading a file', () => {
	const URL_ = 'https://cdn.example.net/videos/clip.mp4';
	// A file the browser loads as `resource` says, read back in the chunks given, base64 as the browser writes them.
	const serve = (resource: Record<string, Json>, chunks: string[] = []) => {
		answers['Page.getFrameTree'] = () => ({frameTree: {frame: {id: 'main'}}});
		answers['Network.loadNetworkResource'] = () => ({resource});
		let read = 0;
		answers['IO.read'] = () => {
			const data = chunks[read] ?? '';
			read += 1;
			return {data: Buffer.from(data).toString('base64'), base64Encoded: true, eof: read >= chunks.length};
		};
	};
	const loadedWith = () => sent.filter((method) => method !== 'IO.read');

	test('loads it in the page’s frame, with its cookies, reads it a chunk at a time into a blob of its server’s type, and closes the stream', async () => {
		let asked: Record<string, Json> = {};
		serve({success: true, httpStatusCode: 200, stream: 'stream-1', headers: {'Content-Type': 'video/mp4; codecs="avc1"'}}, ['first ', 'second ', 'third']);
		const load = answers['Network.loadNetworkResource'];
		answers['Network.loadNetworkResource'] = (params) => {
			asked = params;
			return load?.(params) ?? {};
		};

		const answer = (await runDownload(fakeSession(), URL_, null, store)).unwrap();

		expect(asked).toEqual({frameId: 'main', url: URL_, options: {disableCache: false, includeCredentials: true}});
		expect(saved.map(({file, text}) => ({file, text}))).toEqual([{file: {name: 'clip.mp4', type: 'video/mp4'}, text: 'first second third'}]);
		expect(sent.filter((method) => method === 'IO.read')).toHaveLength(3);
		expect(loadedWith()).toEqual(['Network.enable', 'Page.getFrameTree', 'Network.loadNetworkResource', 'IO.close']);
		expect(answer.split('\n')).toEqual([`Downloaded ${URL_} as a blob, a file passed between tools for a day:`, 'Blob: blob-1', 'Name: clip.mp4']);
		expect(detached).toBe(true);
	});

	test('names the blob as asked', async () => {
		serve({success: true, httpStatusCode: 200, stream: 'stream-1', headers: {}}, ['x']);
		(await runDownload(fakeSession(), URL_, 'Launch clip.mp4', store)).unwrap();
		expect(saved[0]?.file).toEqual({name: 'Launch clip.mp4', type: null});
	});

	test('one its server refuses, or the browser can’t load, saves nothing, saying why, its stream closed', async () => {
		serve({success: false, httpStatusCode: 403, netErrorName: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE', stream: 'stream-1'});
		expect((await runDownload(fakeSession(), URL_, null, store)).unwrapErr()).toMatchObject({kind: 'validation_error', message: `${URL_} could not be downloaded: its server answered HTTP 403.`});
		expect(loadedWith().at(-1)).toBe('IO.close');

		sent = [];
		serve({success: false, netErrorName: 'net::ERR_NAME_NOT_RESOLVED'});
		expect((await runDownload(fakeSession(), URL_, null, store)).unwrapErr()).toMatchObject({message: `${URL_} could not be downloaded: net::ERR_NAME_NOT_RESOLVED.`});
		expect(sent).not.toContain('IO.close');
		expect(saved).toEqual([]);
	});

	test('one larger than a blob may be is refused, and the browser’s stream closed without reading the rest', async () => {
		refuseAfter = 10;
		serve({success: true, httpStatusCode: 200, stream: 'stream-1'}, ['0123456789', 'abcdefghij', 'never read', 'never read']);

		expect((await runDownload(fakeSession(), URL_, null, store)).unwrapErr()).toMatchObject({message: expect.stringContaining('larger than 100 MB')});
		expect(sent.filter((method) => method === 'IO.read')).toHaveLength(2);
		expect(sent.at(-1)).toBe('IO.close');
		expect(detached).toBe(true);
	});
});

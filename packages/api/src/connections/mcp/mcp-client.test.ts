import {afterAll, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';

import {ApiErr} from '@proxy/utils';

mock.module('../../utils/env', () => ({env: {NODE_ENV: 'production', ALLOW_PRIVATE_HOSTS: false}}));

// The server is on the internet.
mock.module('node:dns/promises', () => ({default: {lookup: async () => [{address: '93.184.216.34', family: 4}]}}));

import {callMcpTool, callMcpToolContent, listMcpTools} from './mcp-client';
import type {McpServer} from './mcp-oauth';

const SERVER: McpServer = {
	name: 'Example',
	url: 'https://mcp.example.com/mcp',
	registerUrl: 'https://mcp.example.com/register',
	authorizeUrl: 'https://mcp.example.com/authorize',
	tokenUrl: 'https://mcp.example.com/token',
	scope: 'default',
};

const server = {requests: [] as Array<{url: string; headers: Headers; body: string; method?: string; redirect?: RequestRedirect}>, answer: (): Response => Response.json({})};

const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
	server.requests.push({url: String(input), headers: new Headers(init?.headers), body: typeof init?.body === 'string' ? init.body : '', redirect: init?.redirect});
	return server.answer();
}) as typeof fetch);

afterAll(() => {
	fetchSpy.mockRestore();
});

beforeEach(() => {
	server.requests = [];
});

describe('callMcpTool', () => {
	test('sends one tools/call with the token, no session, and reads a JSON answer', async () => {
		server.answer = () => Response.json({jsonrpc: '2.0', id: 1, result: {content: [{type: 'text', text: '<meetings_data count="0"></meetings_data>'}]}});
		const text = (await callMcpTool(SERVER, 'access-1', 'list_meetings', {time_range: 'last_30_days'})).unwrap();

		expect(text).toBe('<meetings_data count="0"></meetings_data>');
		expect(server.requests[0]?.url).toBe('https://mcp.example.com/mcp');
		expect(server.requests[0]?.headers.get('authorization')).toBe('Bearer access-1');
		expect(server.requests[0]?.headers.has('mcp-session-id')).toBe(false);
		expect(server.requests[0]?.redirect).toBe('error');
		expect(JSON.parse(server.requests[0]?.body ?? '{}')).toEqual({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'list_meetings', arguments: {time_range: 'last_30_days'}}});
	});

	test('reads an answer sent as an event stream', async () => {
		server.answer = () =>
			new Response(`event: message\ndata: ${JSON.stringify({jsonrpc: '2.0', id: 1, result: {content: [{type: 'text', text: 'hello'}]}})}\n\n`, {headers: {'content-type': 'text/event-stream'}});

		expect((await callMcpTool(SERVER, 'access-1', 'get_account_info', {})).unwrap()).toBe('hello');
	});

	test('a token the server turns down is rejected credentials; a failed tool is the server out of reach, in the tool’s words', async () => {
		server.answer = () => new Response('Unauthorized', {status: 401});
		expect((await callMcpTool(SERVER, 'expired', 'list_meetings', {})).unwrapErr().kind).toBe('credentials_rejected');

		server.answer = () => Response.json({jsonrpc: '2.0', id: 1, result: {isError: true, content: [{type: 'text', text: 'Rate limit exceeded, try again in 30 seconds\n'}]}});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({
			kind: 'provider_unreachable',
			message: 'Example answered with an error: Rate limit exceeded, try again in 30 seconds',
		});

		server.answer = () => Response.json({jsonrpc: '2.0', id: 1, result: {isError: true, content: [{type: 'text', text: ' '}]}});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({kind: 'provider_unreachable', message: undefined});
	});

	test('a JSON-RPC error is the server out of reach, in its own words where it has some', async () => {
		server.answer = () => Response.json({jsonrpc: '2.0', id: 1, error: {code: -32602, message: 'Invalid params: limit must be at most 100'}});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({
			kind: 'provider_unreachable',
			message: 'Example answered with an error: Invalid params: limit must be at most 100',
		});

		server.answer = () => Response.json({jsonrpc: '2.0', id: 1});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({kind: 'provider_unreachable', message: undefined});
	});

	test('a 429 says the server is rate limiting, and for how long, where it said', async () => {
		server.answer = () => new Response('Too Many Requests', {status: 429, headers: {'retry-after': '60'}});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({
			kind: 'provider_unreachable',
			cause: {kind: 'http', status: 429, retryAfterMs: 60_000},
			message: 'Example is rate limiting requests. Wait 60 seconds before trying again, and make fewer calls to it at once.',
		});
		// Too long a wait to wait out: the call isn't sent again.
		expect(server.requests).toHaveLength(1);

		server.answer = () => new Response('Too Many Requests', {status: 429});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({
			message: 'Example is rate limiting requests. Wait a minute before trying again, and make fewer calls to it at once.',
		});
	});

	test('a 429 with a short Retry-After is sent again once, after it', async () => {
		const answers = [new Response(null, {status: 429, headers: {'retry-after': '0'}}), Response.json({jsonrpc: '2.0', id: 1, result: {content: [{type: 'text', text: 'hello'}]}})];
		server.answer = () => answers.shift() ?? new Response(null, {status: 500});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrap()).toBe('hello');
		expect(server.requests).toHaveLength(2);

		server.answer = () => new Response(null, {status: 429, headers: {'retry-after': '0'}});
		server.requests = [];
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({
			message: 'Example is rate limiting requests. Wait 1 second before trying again, and make fewer calls to it at once.',
		});
		expect(server.requests).toHaveLength(2);
	});

	test('a server error says its status; one out of reach says so; an answer that is not JSON-RPC says it couldn’t be read', async () => {
		server.answer = () => new Response('Service Unavailable', {status: 503});
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({
			kind: 'provider_unreachable',
			message: 'Example answered with an error (HTTP 503). Try again in a moment.',
		});

		server.answer = () => {
			throw new TypeError('fetch failed');
		};
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({kind: 'provider_unreachable', message: 'Example could not be reached; try again.'});

		server.answer = () => new Response('<html>Bad gateway</html>');
		expect((await callMcpTool(SERVER, 'access-1', 'list_meetings', {})).unwrapErr()).toMatchObject({kind: 'provider_unreachable', message: 'Example answered with something that couldn’t be read.'});
	});

	test('a 403 asking for a scope the sign-in lacks says which, for the model; any other 403 is the token turned down', async () => {
		server.answer = () =>
			new Response(null, {
				status: 403,
				headers: {'www-authenticate': 'Bearer realm="OAuth", error="insufficient_scope", scope="user:read account:read dns.write", error_description="This operation needs the dns.write scope"'},
			});
		const refused = (await callMcpTool(SERVER, 'access-1', 'execute', {})).unwrapErr();
		expect(refused).toMatchObject({kind: 'validation_error'});
		expect('message' in refused ? refused.message : '').toBe(
			'Example turned it down: This operation needs the dns.write scope. The person who connected Example can give the connection that permission: by signing in to it again, granting it, or with a key or token that has it.',
		);

		server.answer = () => new Response('Forbidden', {status: 403});
		expect((await callMcpTool(SERVER, 'access-1', 'execute', {})).unwrapErr().kind).toBe('credentials_rejected');
	});

	test("a 403's body, never read, is let go, for the connection to be used again", async () => {
		let cancelled = false;
		server.answer = () => new Response(new ReadableStream({cancel: () => void (cancelled = true)}), {status: 403});
		expect((await callMcpTool(SERVER, 'access-1', 'execute', {})).unwrapErr().kind).toBe('credentials_rejected');
		expect(cancelled).toBe(true);
	});

	test('a token with its scheme in front is sent as written, for a server that takes one other than Bearer', async () => {
		server.answer = () => Response.json({jsonrpc: '2.0', id: 1, result: {content: [{type: 'text', text: 'ok'}]}});
		(await callMcpTool(SERVER, 'Basic dXNlcjpwYXNz', 'list', {})).unwrap();
		expect(server.requests[0]?.headers.get('authorization')).toBe('Basic dXNlcjpwYXNz');
	});

	test("a failed tool is what the server's toolError makes of it, where it knows", async () => {
		const server = {...SERVER, toolError: (text: string) => (text.includes('not_found') ? ApiErr.notFound('record') : null)};
		fetchSpy.mockImplementation((async (_input: string | URL | Request) =>
			Response.json({jsonrpc: '2.0', id: 1, result: {isError: true, content: [{type: 'text', text: 'object_not_found'}]}})) as typeof fetch);
		expect((await callMcpTool(server, 'access-1', 'fetch', {})).unwrapErr().kind).toBe('not_found');

		fetchSpy.mockImplementation((async (_input: string | URL | Request) =>
			Response.json({jsonrpc: '2.0', id: 1, result: {isError: true, content: [{type: 'text', text: 'rate_limited'}]}})) as typeof fetch);
		expect((await callMcpTool(server, 'access-1', 'fetch', {})).unwrapErr().kind).toBe('provider_unreachable');
	});
});

// A server that keeps a session, as any custom one may: initialized first, the call sent with its
// session, and the session ended after.
describe('a server with a handshake', () => {
	const stateful: McpServer = {...SERVER, handshake: true};

	function statefulServer(answer: (message: {id?: number; method?: string; params?: Record<string, unknown>}) => Response): void {
		fetchSpy.mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			const body = typeof init?.body === 'string' ? init.body : '';
			server.requests.push({url: String(input), headers: new Headers(init?.headers), body, method: init?.method ?? 'GET', redirect: init?.redirect});
			if (init?.method === 'DELETE') {
				return new Response(null, {status: 200});
			}
			const message = JSON.parse(body) as {id?: number; method?: string; params?: Record<string, unknown>};
			if (message.method === 'initialize') {
				return Response.json(
					{jsonrpc: '2.0', id: message.id, result: {protocolVersion: '2025-03-26', capabilities: {}, serverInfo: {name: 'x', version: '1'}}},
					{headers: {'mcp-session-id': 'session-1'}},
				);
			}
			if (message.method === 'notifications/initialized') {
				return new Response(null, {status: 202});
			}
			return answer(message);
		}) as typeof fetch);
	}

	test('initializes, tells the server it is ready, calls with the session and the version the server chose, and ends it', async () => {
		statefulServer((message) => Response.json({jsonrpc: '2.0', id: message.id, result: {content: [{type: 'text', text: 'hello'}]}}));
		expect((await callMcpTool(stateful, null, 'greet', {name: 'Alex'})).unwrap()).toBe('hello');

		const methods = server.requests.map((request) => (request.body ? (JSON.parse(request.body) as {method?: string}).method : 'DELETE'));
		expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/call', 'DELETE']);
		expect(server.requests[0]?.headers.has('authorization')).toBe(false);
		expect(server.requests[0]?.headers.has('mcp-session-id')).toBe(false);
		expect(server.requests[2]?.headers.get('mcp-session-id')).toBe('session-1');
		expect(server.requests[2]?.headers.get('mcp-protocol-version')).toBe('2025-03-26');
		expect(server.requests[3]?.headers.get('mcp-session-id')).toBe('session-1');
		expect(server.requests.map((request) => request.redirect)).toEqual(['error', 'error', 'error', 'error']);
	});

	test('lists every page of tools, leaving out what does not read as one', async () => {
		const search = {name: 'search', inputSchema: {type: 'object', properties: {q: {type: 'string'}}}, annotations: {readOnlyHint: true}};
		const publish = {name: 'publish', description: 'Publishes.', inputSchema: {type: 'object'}};
		statefulServer((message) => {
			const cursor = message.params?.cursor;
			const result = cursor === 'page-2' ? {tools: [publish, {inputSchema: {}}]} : {tools: [search], nextCursor: 'page-2'};
			return Response.json({jsonrpc: '2.0', id: message.id, result});
		});

		expect((await listMcpTools(stateful, 'access-1')).unwrap()).toEqual([search, publish]);
		expect(server.requests[2]?.headers.get('authorization')).toBe('Bearer access-1');
	});
});

describe('callMcpToolContent', () => {
	function answering(result: Record<string, unknown>): void {
		fetchSpy.mockImplementation((async (_input: string | URL | Request) => Response.json({jsonrpc: '2.0', id: 1, result})) as typeof fetch);
	}

	test('reads its files, text resources, links and JSON beside its text, which stays as it always was', async () => {
		answering({
			content: [
				{type: 'text', text: 'The frame as it looks now:'},
				{type: 'image', data: 'AQID', mimeType: 'image/png'},
				{type: 'resource', resource: {uri: 'file:///exports/pricing-review.pdf', mimeType: 'application/pdf', blob: 'BAU='}},
				{type: 'resource', resource: {uri: 'file:///notes/launch-plan.md', mimeType: 'text/markdown', text: '# Plan'}},
				{type: 'resource_link', uri: 'https://design.example.com/file/abc', name: 'Homepage'},
			],
			structuredContent: {company: 'Example Co', employees: 40},
		});
		const content = (await callMcpToolContent(SERVER, 'access-1', 'get_screenshot', {})).unwrap();

		expect(content.text).toBe('The frame as it looks now:\n\n\n\n');
		expect(content.structuredContent).toEqual({company: 'Example Co', employees: 40});
		expect(content.files.map((file) => [[...file.bytes], file.type, file.name])).toEqual([
			[[1, 2, 3], 'image/png', null],
			[[4, 5], 'application/pdf', 'pricing-review.pdf'],
		]);
		expect(content.resources).toEqual([{uri: 'file:///notes/launch-plan.md', text: '# Plan'}]);
		expect(content.links).toEqual([{uri: 'https://design.example.com/file/abc', name: 'Homepage'}]);
	});

	test('a part or JSON a server writes otherwise than the spec says is left out, its text read as before', async () => {
		answering({
			content: [
				{type: 'text', text: 'Enriched.'},
				{type: 'image', data: 42},
			],
			structuredContent: ['not', 'an', 'object'],
		});

		expect((await callMcpToolContent(SERVER, 'access-1', 'enrich', {})).unwrap()).toEqual({text: 'Enriched.\n', structuredContent: null, files: [], resources: [], links: []});
	});
});

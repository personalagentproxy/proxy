import {afterAll, describe, expect, test} from 'bun:test';

import {remoteBrowserBackend} from './remote';

/**
 * The client's side of the protocol, against a stand-in service with canned answers: what each
 * method sends, and what each kind of answer comes back as. The protocol end to end, this client
 * against the service that speaks it, is tested where that service is, in the internal repo.
 */

const TOKEN = 'a-token-long-enough-for-the-tests-to-use';

type Seen = {method: string; path: string; authorization: string | null; requestId: string | null; body: string};
const seen: Seen[] = [];

function json(body: unknown, status = 200): Response {
	return Response.json(body, {status});
}

const service = Bun.serve({
	port: 0,
	async fetch(request) {
		const {pathname} = new URL(request.url);
		seen.push({method: request.method, path: pathname, authorization: request.headers.get('authorization'), requestId: request.headers.get('x-request-id'), body: await request.text()});
		if (request.headers.get('authorization') !== `Bearer ${TOKEN}`) {
			return json({error: {kind: 'unauthenticated'}}, 401);
		}
		if (pathname === '/browsers' && request.method === 'POST') {
			return seen.at(-1)?.body.includes('"sessionId":"taken"') ? json({error: {kind: 'conflict', message: 'That session has a browser already'}}, 409) : json({ref: 'b1'});
		}
		if (pathname === '/browsers/b%201' && request.method === 'GET') {
			return json({cdpUrl: 'wss://connect.example.com/?session=b1', liveViewUrl: 'https://view.example.com/b1'});
		}
		if (pathname === '/browsers/b1' && request.method === 'DELETE') {
			return json({});
		}
		if (pathname === '/browsers/gone') {
			return json({error: {kind: 'not_found', message: 'There is no such browser'}}, 404);
		}
		if (pathname === '/browsers/odd') {
			return json({cdpUrl: 'not an address', liveViewUrl: ''});
		}
		if (pathname === '/browsers/broken') {
			return new Response('<html>502 Bad Gateway</html>', {status: 502});
		}
		return json({error: {kind: 'not_found'}}, 404);
	},
});

const remote = remoteBrowserBackend({url: `http://localhost:${service.port}/`, token: TOKEN});

afterAll(async () => {
	await service.stop(true);
});

describe('the remote browser backend', () => {
	test('sends each method as its route, with the token, the ref encoded in the path', async () => {
		expect((await remote.create({tenant: 'org-1', sessionId: 'one'})).unwrap()).toBe('b1');
		expect((await remote.reach('b 1')).unwrap()).toEqual({cdpUrl: 'wss://connect.example.com/?session=b1', liveViewUrl: 'https://view.example.com/b1'});
		expect((await remote.destroy('b1')).unwrap()).toBeUndefined();

		expect(seen.map(({method, path}) => `${method} ${path}`)).toEqual(['POST /browsers', 'GET /browsers/b%201', 'DELETE /browsers/b1']);
		expect(seen.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
		expect(JSON.parse(seen[0]!.body)).toEqual({tenant: 'org-1', sessionId: 'one'});
		expect(seen[1]!.body).toBe('');
		expect(seen[2]!.body).toBe('');
	});

	test('what the service refuses comes back as the api’s kind, with its words', async () => {
		expect((await remote.create({tenant: 'org-1', sessionId: 'taken'})).unwrapErr()).toMatchObject({kind: 'conflict', message: 'That session has a browser already'});
		expect((await remote.reach('gone')).unwrapErr()).toMatchObject({kind: 'not_found', message: 'There is no such browser'});
		expect((await remote.destroy('gone')).unwrapErr()).toMatchObject({kind: 'not_found'});
	});

	test('sends the headers it is given with each request, such as the api’s request id', async () => {
		let requestId = 'first';
		const withId = remoteBrowserBackend({url: `http://localhost:${service.port}`, token: TOKEN, headers: () => ({'x-request-id': requestId})});
		await withId.reach('b 1');
		requestId = 'second';
		await withId.destroy('b1');
		expect(seen.slice(-2).map((request) => request.requestId)).toEqual(['first', 'second']);
		expect(seen.at(-1)?.authorization).toBe(`Bearer ${TOKEN}`);
	});

	test('a wrong token is the service being unavailable to this server', async () => {
		const other = remoteBrowserBackend({url: `http://localhost:${service.port}`, token: 'another'});
		expect((await other.create({tenant: 'org-1', sessionId: 'one'})).unwrapErr()).toMatchObject({kind: 'unavailable'});
	});

	test('a service that cannot be reached, or answers with something else, is a provider out of reach', async () => {
		expect((await remoteBrowserBackend({url: 'http://localhost:1', token: TOKEN}).reach('nothing')).unwrapErr()).toMatchObject({kind: 'provider_unreachable'});
		expect((await remote.reach('broken')).unwrapErr()).toMatchObject({kind: 'provider_unreachable'});
		expect((await remote.reach('odd')).unwrapErr()).toMatchObject({kind: 'provider_unreachable'});
	});
});

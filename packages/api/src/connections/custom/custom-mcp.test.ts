import {afterAll, beforeEach, expect, mock, spyOn, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';

const markCredentialRejected = mock(async () => Ok(true));
mock.module('@proxy/db/connection', () => ({markCredentialRejected, claimCredentialRefresh: mock(), endCredentialRefresh: mock()}));

mock.module('../../utils/env', () => ({env: {NODE_ENV: 'production', ALLOW_PRIVATE_HOSTS: false}}));

// The server is on the internet.
mock.module('node:dns/promises', () => ({default: {lookup: async () => [{address: '93.184.216.34', family: 4}]}}));

mock.module('../../utils/secret-crypto', () => ({
	encryptSecret: (plaintext: string): Result<string, ApiError> => Ok(`enc:${plaintext}`),
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

const {callCustomTool} = await import('./custom-mcp');

// A server keeping no session, turning down the first `turnDowns` requests: the authorization each came with.
const server = {sent: [] as Array<string | null>, turnDowns: 0};

const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (_input: string | URL | Request, init?: RequestInit) => {
	const message = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {method?: string};
	if (message.method === 'tools/call') {
		server.sent.push(new Headers(init?.headers).get('authorization'));
	}
	if (message.method === 'tools/call' && server.sent.length <= server.turnDowns) {
		return new Response('Unauthorized', {status: 401});
	}
	return Response.json({jsonrpc: '2.0', id: 1, result: {protocolVersion: '2025-06-18', content: [{type: 'text', text: 'Three open tickets'}]}});
}) as typeof fetch);

afterAll(() => {
	fetchSpy.mockRestore();
});

beforeEach(() => {
	mock.clearAllMocks();
	server.sent = [];
});

for (const [credential, authorization] of [
	[{auth: 'token', token: 'token-1'}, 'Bearer token-1'],
	[{auth: 'none'}, null],
] as const) {
	test(`a custom server's ${credential.auth === 'none' ? 'connection without a sign-in' : 'token'}, turned down, is sent once more as it is, and noted only when turned down again`, async () => {
		const connection = {id: 'conn-1', credential: `enc:${JSON.stringify({url: 'https://mcp.example.com/mcp', ...credential})}`};
		server.turnDowns = 1;
		expect((await callCustomTool(connection, 'list_tickets', {})).unwrap().text).toBe('Three open tickets');
		expect(server.sent).toEqual([authorization, authorization]);
		expect(markCredentialRejected).not.toHaveBeenCalled();

		server.sent = [];
		server.turnDowns = 2;
		expect((await callCustomTool(connection, 'list_tickets', {})).unwrapErr().kind).toBe('credentials_rejected');
		expect(markCredentialRejected).toHaveBeenCalledWith({connectionId: 'conn-1', credential: connection.credential});
	});
}

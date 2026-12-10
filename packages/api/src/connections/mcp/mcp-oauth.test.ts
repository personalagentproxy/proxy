import {afterAll, expect, mock, spyOn, test} from 'bun:test';

import type {ApiError} from '@proxy/utils';

mock.module('../../utils/env', () => ({env: {NODE_ENV: 'production', ALLOW_PRIVATE_HOSTS: false}}));

// The server is on the internet.
mock.module('node:dns/promises', () => ({default: {lookup: async () => [{address: '93.184.216.34', family: 4}]}}));

import {refreshMcpTokens, type McpServer} from './mcp-oauth';

const SERVER: McpServer = {
	name: 'Example',
	url: 'https://mcp.example.com/mcp',
	registerUrl: 'https://mcp.example.com/register',
	authorizeUrl: 'https://mcp.example.com/authorize',
	tokenUrl: 'https://mcp.example.com/token',
	scope: 'default',
};

let answer = (): Response => Response.json({});

const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (_input: string | URL | Request) => answer()) as typeof fetch);

afterAll(() => {
	fetchSpy.mockRestore();
});

test('a refresh is turned down only where the token endpoint says the grant or its client is no good; anything else, a 429 above all, leaves the sign-in alone', async () => {
	const answers: Array<[() => Response, ApiError['kind']]> = [
		[() => Response.json({error: 'invalid_grant'}, {status: 400}), 'credentials_rejected'],
		[() => Response.json({error: 'invalid_client'}, {status: 401}), 'credentials_rejected'],
		[() => Response.json({error: 'unauthorized_client'}, {status: 400}), 'credentials_rejected'],
		[() => new Response('Too Many Requests', {status: 429}), 'provider_unreachable'],
		[() => Response.json({error: 'invalid_grant'}, {status: 429}), 'provider_unreachable'],
		[() => Response.json({error: 'invalid_request'}, {status: 400}), 'provider_unreachable'],
		[() => new Response('Unauthorized', {status: 401}), 'provider_unreachable'],
		[() => new Response('Bad Gateway', {status: 502}), 'provider_unreachable'],
	];
	for (const [given, kind] of answers) {
		answer = given;
		const refreshed = await refreshMcpTokens(SERVER, {clientId: 'client-1', accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null});
		expect(refreshed.unwrapErr().kind).toBe(kind);
	}
});

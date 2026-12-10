import {afterAll, describe, expect, mock, spyOn, test} from 'bun:test';

import type {ApiError} from '@proxy/utils';

mock.module('../../utils/env', () => ({env: {NODE_ENV: 'production', ALLOW_PRIVATE_HOSTS: false}}));

// The server is on the internet.
mock.module('node:dns/promises', () => ({default: {lookup: async () => [{address: '93.184.216.34', family: 4}]}}));

import {exchangeMcpCode, refreshMcpTokens, type McpServer} from './mcp-oauth';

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

describe('the scopes a sign-in keeps', () => {
	const server = {...SERVER, scope: 'notes.read notes.write'};
	const signIn = {redirectUri: 'https://app.example.com/callback', code: 'code-1', verifier: 'verifier-1', clientId: 'client-1'};
	const credential = {clientId: 'client-1', accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null};

	test('are those the token response granted, which may be fewer than were asked for', async () => {
		answer = () => Response.json({access_token: 'access-1', refresh_token: 'refresh-1', scope: 'notes.read'});

		expect((await exchangeMcpCode(server, signIn)).unwrap().scopes).toEqual(['notes.read']);
	});

	test('are those asked for where the response names none, as OAuth has it say only what differs', async () => {
		answer = () => Response.json({access_token: 'access-1'});

		expect((await exchangeMcpCode(server, signIn)).unwrap().scopes).toEqual(['notes.read', 'notes.write']);
	});

	test('are renewed with every refresh, and kept where it names none', async () => {
		answer = () => Response.json({access_token: 'access-2'});
		expect((await refreshMcpTokens(server, {...credential, scopes: ['notes.read']})).unwrap()).toMatchObject({accessToken: 'access-2', scopes: ['notes.read']});

		answer = () => Response.json({access_token: 'access-3', scope: 'notes.read notes.write'});
		expect((await refreshMcpTokens(server, {...credential, scopes: ['notes.read']})).unwrap().scopes).toEqual(['notes.read', 'notes.write']);
	});

	test('stay unknown for a sign-in kept without them, until a refresh names them', async () => {
		answer = () => Response.json({access_token: 'access-2'});

		expect((await refreshMcpTokens(server, credential)).unwrap()).not.toHaveProperty('scopes');
	});
});

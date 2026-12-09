import {createHash} from 'node:crypto';

import {beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';

const findAccountConnection = mock();
const createConnection = mock();
const renewConnection = mock();

mock.module('@proxy/db/connection', () => ({
	getConnectionWithCredential: mock(),
	findAccountConnection,
	createConnection,
	renewConnection,
	setConnectionSharing: mock(),
	updateConnectionCredential: mock(),
	getConnectionCredential: mock(async () => Ok(null)),
	updateConnectionTools: mock(),
	updateListedTools: mock(async () => Ok(undefined)),
	updateConnectionName: mock(),
}));

mock.module('@proxy/db/organization', () => ({getMembership: mock(async () => Ok({role: 'owner'})), listMemberNames: mock(async () => Ok([]))}));

const requireViewer = mock(async () => Ok({orgId: 'org-1', userId: 'user-1', slug: 'org-1', name: 'Workspace', role: 'owner', onboarded: true, experiments: []}));

mock.module('../../utils/user-org', () => ({requireViewer, requireOwner: requireViewer}));

mock.module('../../observability/log', () => ({
	log: {debug: mock(), info: mock(), warn: mock(), error: mock()},
	serializeError: mock(() => ({})),
}));

mock.module('../../utils/env', () => ({env: {NODE_ENV: 'production', APP_URL: 'https://app.example.com'}}));

// The servers are on the internet.
mock.module('node:dns/promises', () => ({default: {lookup: async () => [{address: '93.184.216.34', family: 4}]}}));

// Readable stand-ins for encryption, so a test can see what was stored.
mock.module('../../utils/secret-crypto', () => ({
	encryptSecret: (plaintext: string): Result<string, ApiError> => Ok(`enc:${plaintext}`),
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

// None of the integrations' modules is needed here: what they declare is the integrations' own.
mock.module('../integrations', () => ({apiIntegration: () => undefined, apiIntegrations: () => []}));

const CALLBACK = 'https://app.example.com/api/connections/granola/callback';

// Granola's authorization server: each request, and its answers.
const granola = {requests: [] as Array<{url: URL; body: string}>, userinfo: {sub: 'user-1', email: 'Alex@Example.com'} as object};

spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
	granola.requests.push({url, body: typeof init?.body === 'string' ? init.body : ''});
	if (url.pathname === '/oauth2/register') {
		return Response.json({client_id: 'client-1'}, {status: 201});
	}
	if (url.pathname === '/oauth2/token') {
		return Response.json({access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600});
	}
	return Response.json(granola.userinfo);
}) as typeof fetch);

// The sign-in routes the api makes of Granola's declaration.
async function routes() {
	const {mcpConnectRoutes} = await import('../mcp/mcp-connect');
	const {GRANOLA_MCP} = await import('./built-in');
	return mcpConnectRoutes(GRANOLA_MCP);
}

function makeRes() {
	const cookies: Array<{name: string; value: string; options: Record<string, unknown>}> = [];
	const res = {
		cookies,
		redirect: mock(),
		cookie: mock((name: string, value: string, options: Record<string, unknown>) => {
			cookies.push({name, value, options});
		}),
		clearCookie: mock(),
		status: mock(() => res),
		json: mock(() => res),
	};
	return res;
}

const user = {userId: 'user-1', email: 'alex@example.com'};

// The start route for a real state cookie and Granola sign-in address.
async function start(query: Record<string, string> = {}) {
	const {handleStart: handleStartGranolaRoute} = await routes();
	const res = makeRes();
	await handleStartGranolaRoute({user, params: {org: 'org-1'}, query, headers: {}} as never, res as never);
	const cookie = res.cookies.find((candidate) => candidate.name === 'proxy.granola-state');
	const authorizeUrl = new URL(res.redirect.mock.calls[0]?.[0] as string);
	return {res, cookie, authorizeUrl, state: authorizeUrl.searchParams.get('state') ?? ''};
}

async function callback(args: {cookie: string; query: Record<string, string>; userId?: string}) {
	const {handleCallback: handleGranolaCallbackRoute} = await routes();
	const res = makeRes();
	await handleGranolaCallbackRoute({user: {...user, userId: args.userId ?? user.userId}, query: args.query, headers: {cookie: `proxy.granola-state=${args.cookie}`}} as never, res as never);
	return res;
}

beforeEach(() => {
	mock.clearAllMocks();
	granola.requests = [];
	findAccountConnection.mockResolvedValue(Ok(null));
	createConnection.mockResolvedValue(Ok({id: 'conn-1', ownerUserId: 'user-1', sharedWithEveryone: false, shares: []}));
	renewConnection.mockResolvedValue(Ok(undefined));
});

describe('handleStartGranolaRoute', () => {
	test('registers with Granola and sends the browser to its sign-in with PKCE, for the MCP server', async () => {
		const {res, cookie, authorizeUrl} = await start();

		expect(JSON.parse(granola.requests[0]?.body ?? '{}')).toMatchObject({redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token']});
		expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://mcp-auth.granola.ai/oauth2/authorize');
		expect(authorizeUrl.searchParams.get('client_id')).toBe('client-1');
		expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(CALLBACK);
		expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
		expect(authorizeUrl.searchParams.get('resource')).toBe('https://mcp.granola.ai/mcp');
		expect(authorizeUrl.searchParams.get('scope')).toContain('offline_access');
		expect(cookie?.options).toMatchObject({httpOnly: true, sameSite: 'lax', path: '/api/connections/granola'});
		expect(res.redirect).toHaveBeenCalledTimes(1);
	});
});

describe('handleGranolaCallbackRoute', () => {
	test('trades the code with the PKCE verifier and makes the connection, notes and transcripts on', async () => {
		const {cookie, authorizeUrl, state} = await start();
		const res = await callback({cookie: cookie?.value ?? '', query: {state, code: 'code-1'}});

		const token = new URLSearchParams(granola.requests.find((request) => request.url.pathname === '/oauth2/token')?.body);
		expect(token.get('code')).toBe('code-1');
		expect(
			createHash('sha256')
				.update(token.get('code_verifier') ?? '')
				.digest('base64url'),
		).toBe(authorizeUrl.searchParams.get('code_challenge') ?? '');
		const created = createConnection.mock.calls[0]?.[0];
		expect(created).toMatchObject({orgId: 'org-1', integrationId: 'granola', account: 'alex@example.com', defaults: ['readNotes', 'readTranscripts']});
		expect(JSON.parse(String(created.credential).replace(/^enc:/, ''))).toMatchObject({auth: 'oauth', clientId: 'client-1', accessToken: 'access-1', refreshToken: 'refresh-1'});
		expect(res.clearCookie).toHaveBeenCalled();
		expect(res.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/connections/conn-1?added');
	});

	test('signing in to an account already connected gives that connection the new tokens', async () => {
		findAccountConnection.mockResolvedValue(Ok({id: 'conn-old', ownerUserId: 'user-1', sharedWithEveryone: false, shares: []}));
		const {cookie, state} = await start();
		const res = await callback({cookie: cookie?.value ?? '', query: {state, code: 'code-1'}});

		expect(createConnection).not.toHaveBeenCalled();
		expect(findAccountConnection).toHaveBeenCalledWith(expect.objectContaining({orgId: 'org-1', userId: 'user-1'}), {integrationId: 'granola', account: 'alex@example.com', providerAccountId: null});
		expect(renewConnection.mock.calls[0]?.[0]).toMatchObject({connectionId: 'conn-old'});
		expect(res.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/connections/conn-old');
	});

	test('a state that does not match, or another user, connects nothing', async () => {
		const {cookie, state} = await start();
		const forged = await callback({cookie: cookie?.value ?? '', query: {state: 'forged', code: 'code-1'}});
		const otherUser = await callback({cookie: cookie?.value ?? '', query: {state, code: 'code-1'}, userId: 'user-2'});

		expect(forged.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/connections/new?error=granola');
		expect(otherUser.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/connections/new?error=granola');
		expect(granola.requests.some((request) => request.url.pathname === '/oauth2/token')).toBe(false);
		expect(createConnection).not.toHaveBeenCalled();
	});

	test('a sign-in turned down at Granola goes back to the catalog', async () => {
		const {cookie, state} = await start();
		const res = await callback({cookie: cookie?.value ?? '', query: {state, error: 'access_denied'}});

		expect(res.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/connections/new?error=granola');
		expect(createConnection).not.toHaveBeenCalled();
	});

	test('a sign-in started from the welcome flow ends on its page for the connection, or back on its catalog', async () => {
		const done = await start({returnTo: 'welcome'});
		const finished = await callback({cookie: done.cookie?.value ?? '', query: {state: done.state, code: 'code-1'}});
		expect(createConnection).toHaveBeenCalledTimes(1);
		expect(finished.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/welcome/connections/conn-1');

		const turnedDown = await start({returnTo: 'welcome'});
		const failed = await callback({cookie: turnedDown.cookie?.value ?? '', query: {state: turnedDown.state, error: 'access_denied'}});
		expect(failed.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/welcome/connections?error=granola');
	});

	test('an unknown returnTo is ignored', async () => {
		const {cookie, state} = await start({returnTo: 'https://evil.example.com'});
		const res = await callback({cookie: cookie?.value ?? '', query: {state, code: 'code-1'}});

		expect(res.redirect).toHaveBeenCalledWith('https://app.example.com/org-1/connections/conn-1?added');
	});
});

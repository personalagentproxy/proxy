import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError, Experiment} from '@proxy/utils';
import type {BrowserSessionRow} from '@proxy/db/browser-session';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

/**
 * Connecting a website and signing in to it, on the fake browser backend, with the database's
 * rows kept in memory and Playwright stood in for by a browser that records what was done in it.
 */

// The database: the connection, and the browser sessions by connection.
const sessions = new Map<string, BrowserSessionRow>();

const createBrowserSession = mock(async (data: Omit<BrowserSessionRow, 'heldByTaskId' | 'heldAt' | 'reason' | 'lastUsedAt' | 'createdAt'>) => {
	if (sessions.has(data.connectionId)) {
		return Ok(null);
	}
	const row: BrowserSessionRow = {...data, heldByTaskId: null, heldAt: null, reason: null, lastUsedAt: new Date(), createdAt: new Date()};
	sessions.set(data.connectionId, row);
	return Ok(row);
});

mock.module('@proxy/db/browser-session', () => ({
	getBrowserSession: async (connectionId: string) => Ok(sessions.get(connectionId) ?? null),
	createBrowserSession,
	deleteBrowserSession: async (sessionId: string) => {
		const found = [...sessions.values()].find((session) => session.id === sessionId);
		if (found === undefined) {
			return Ok(false);
		}
		sessions.delete(found.connectionId);
		return Ok(true);
	},
	listIdleBrowserSessions: async (controller: string, before: Date) => Ok([...sessions.values()].filter((session) => session.controller === controller && session.lastUsedAt < before)),
	holdBrowserSession: async () => Ok(false),
	handOverBrowserSession: async () => Ok(false),
	handBackBrowserSession: async (sessionId: string) => {
		const found = [...sessions.values()].find((session) => session.id === sessionId);
		if (found === undefined || found.controller !== 'person' || found.heldByTaskId === null) {
			return Ok(false);
		}
		sessions.set(found.connectionId, {...found, controller: 'agent', reason: null, lastUsedAt: new Date()});
		return Ok(true);
	},
	touchBrowserSession: async () => Ok(undefined),
}));

mock.module('@proxy/db/task', () => ({
	getHoldingTask: async (_orgId: string, taskId: string) => Ok(taskId === 'task-1' ? {id: 'task-1', parentId: null, title: 'Order the blue socks', lastActiveAt: new Date(), finishedAt: null} : null),
}));

const websiteRow = {
	id: 'site-1',
	integrationId: 'website',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [],
	account: 'shop.example.com',
	createdAt: new Date('2026-11-01T00:00:00Z'),
	tools: null,
	name: null,
	defaults: [],
	credential: null as string | null,
	credentialRejectedAt: null as Date | null,
};

const getConnectionWithCredential = mock(async () => Ok({...websiteRow}));
const findAccountConnection = mock(async () => Ok(null));
const createConnection = mock(async (data: {account: string; ownerUserId: string; sharedWithEveryone: boolean; defaults?: string[]}) =>
	Ok({...websiteRow, ...data, defaults: (data.defaults ?? []).map((actionId) => ({actionId})), credential: undefined}),
);
const updateConnectionCredential = mock(async () => Ok(true));

mock.module('@proxy/db/connection', () => ({
	getConnectionWithCredential,
	getConnectionWithCredentialById: getConnectionWithCredential,
	findAccountConnection,
	createConnection,
	updateConnectionCredential,
}));

mock.module('@proxy/db/organization', () => ({listMemberNames: async () => Ok([])}));

const viewer = {orgId: 'org-1', userId: 'user-1', slug: 'org-1', name: 'Workspace', role: 'member', onboarded: true, experiments: ['browser'] as Experiment[]};

mock.module('../../utils/user-org', () => ({requireViewer: async () => Ok(viewer)}));

// Readable stand-ins for encryption, so a test can see what was stored.
mock.module('../../utils/secret-crypto', () => ({
	encryptSecret: (plaintext: string): Result<string, ApiError> => Ok(`enc:${plaintext}`),
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

mock.module('../../connections/integrations', () => ({apiIntegration: () => undefined, apiIntegrations: () => []}));

// The server's settings: none this needs, and not the environment's, which may lack what the api needs to start.
mock.module('../../utils/env', () => ({env: {}}));

let backend: FakeBrowserBackend | null = fakeBrowserBackend();

// No blob is made here: the store is there only as what the website's tools import.
mock.module('../../backends/backends', () => ({
	browserBackend: async () => backend,
	sandboxBackend: async () => null,
	blobBackend: () => Promise.reject(new Error('No blob store in these tests')),
}));

// The browser Playwright reaches: what was done in it, what it holds, and whether it can be reached.
const SAVED = {
	cookies: [{name: 'session', value: 'abc', domain: '.shop.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const}],
	origins: [{origin: 'https://shop.example.com', localStorage: [{name: 'device', value: 'd-1'}]}],
};

// A page open in the remote browser: where it is, and its origin's localStorage, null for one
// that can't be read just now.
type OpenPage = {url: string; storage: Array<{name: string; value: string}> | null};

const browser = {
	reachable: true,
	connectedTo: [] as string[],
	done: [] as string[],
	disconnected: 0,
	// What the person left open, and the cookies the browser has.
	open: [] as OpenPage[],
	cookies: [] as Array<Record<string, unknown>>,
};

function page(name: string, open?: OpenPage) {
	return {
		url: () => open?.url ?? 'about:blank',
		route: async (pattern: string) => void browser.done.push(`${name} route ${pattern}`),
		goto: async (url: string) => void browser.done.push(`${name} goto ${url}`),
		// Reading the page's localStorage is a call without entries; restoring one sets them.
		evaluate: async (_run: unknown, entries?: Array<{name: string; value: string}>) => {
			if (entries === undefined) {
				if (open?.storage === null || open === undefined) {
					throw new Error('Execution context was destroyed');
				}
				return open.storage;
			}
			browser.done.push(`${name} set ${entries.map((entry) => `${entry.name}=${entry.value}`).join(',')}`);
		},
		close: async () => void browser.done.push(`${name} close`),
	};
}

// Playwright's storage state is no part of it: on a connection just made it knows no origin.
const context = {
	pages: () => (browser.open.length === 0 ? [page('first page')] : browser.open.map((open, index) => page(index === 0 ? 'first page' : `page ${index + 1}`, open))),
	newPage: async () => page('new page'),
	addCookies: async (cookies: Array<{name: string}>) => void browser.done.push(`cookies ${cookies.map((cookie) => cookie.name).join(',')}`),
	cookies: async () => browser.cookies,
};

mock.module('playwright-core', () => ({
	chromium: {
		connectOverCDP: async (cdpUrl: string) => {
			if (!browser.reachable) {
				throw new Error('connect ECONNREFUSED');
			}
			browser.connectedTo.push(cdpUrl);
			return {contexts: () => [context], close: async () => void (browser.disconnected += 1)};
		},
	},
}));

const routes = await import('./routes');
const {sweepIdleBrowsers} = await import('./sweeper');
const {WEBSITE_INTEGRATION} = await import('./integration');

function request(body: unknown = {}, connectionId = 'site-1') {
	return {user: {userId: 'user-1', email: 'alex@example.com', experiments: []}, params: {org: 'org-1', connectionId}, body} as never;
}

beforeEach(() => {
	mock.clearAllMocks();
	sessions.clear();
	backend = fakeBrowserBackend();
	viewer.experiments = ['browser'];
	viewer.role = 'member';
	websiteRow.ownerUserId = 'user-1';
	websiteRow.sharedWithEveryone = false;
	websiteRow.credential = null;
	websiteRow.credentialRejectedAt = null;
	browser.reachable = true;
	browser.connectedTo = [];
	browser.done = [];
	browser.disconnected = 0;
	browser.open = [{url: 'https://shop.example.com/account', storage: SAVED.origins[0]!.localStorage}];
	browser.cookies = SAVED.cookies;
});

describe('connecting a website', () => {
	test('makes the connection by the site’s host, signed in to by no one yet, its pages read and acted on by agents once it is', async () => {
		const made = (await routes.handleConnectWebsiteRoute(request({url: 'https://www.Shop.example.com/orders'}))).unwrap();

		expect(createConnection).toHaveBeenCalledWith({orgId: 'org-1', ownerUserId: 'user-1', sharedWithEveryone: false, integrationId: 'website', account: 'shop.example.com', defaults: ['read', 'act']});
		expect(made).toMatchObject({integrationId: 'website', account: 'shop.example.com', signInNeeded: true, defaults: ['read', 'act']});
	});

	test('refuses what is no website, and a site that moves money, saying which', async () => {
		expect((await routes.handleConnectWebsiteRoute(request({url: 'localhost:3000'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('such as amazon.com')});
		expect((await routes.handleConnectWebsiteRoute(request({url: 'www.paypal.com'}))).unwrapErr()).toMatchObject({
			kind: 'validation_error',
			message: expect.stringContaining('paypal.com isn’t supported yet'),
		});
		expect(createConnection).not.toHaveBeenCalled();
	});

	test('refuses a second connection of a site the person has, but not one another member shared', async () => {
		findAccountConnection.mockResolvedValueOnce(Ok({...websiteRow}) as never);
		expect((await routes.handleConnectWebsiteRoute(request({url: 'shop.example.com'}))).unwrapErr()).toMatchObject({kind: 'conflict'});

		findAccountConnection.mockResolvedValueOnce(Ok({...websiteRow, ownerUserId: 'user-2', sharedWithEveryone: true}) as never);
		expect((await routes.handleConnectWebsiteRoute(request({url: 'shop.example.com'}))).isOk()).toBe(true);
	});

	test('is not offered without the experiment, or without a browser backend', async () => {
		viewer.experiments = [];
		expect((await routes.handleConnectWebsiteRoute(request({url: 'shop.example.com'}))).unwrapErr()).toMatchObject({kind: 'unavailable'});

		viewer.experiments = ['browser'];
		backend = null;
		expect((await routes.handleConnectWebsiteRoute(request({url: 'shop.example.com'}))).unwrapErr()).toMatchObject({kind: 'unavailable'});
		expect(createConnection).not.toHaveBeenCalled();
	});
});

describe('signing in', () => {
	test('opens a browser for the person on the site, and shows them its live view', async () => {
		const view = (await routes.handleStartSignInRoute(request())).unwrap();

		expect(view).toEqual({session: {controller: 'person', task: null, reason: null}});
		expect(backend?.running()).toEqual(['browser-1']);
		expect(sessions.get('site-1')).toMatchObject({orgId: 'org-1', backendId: 'fake', backendRef: 'browser-1', controller: 'person'});
		expect(browser.connectedTo).toEqual(['wss://browsers.test/browser-1']);
		expect(browser.done).toEqual(['first page goto https://shop.example.com/']);
		expect(browser.disconnected).toBe(1);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual(view);
	});

	test('signing in again restores what was kept, the cookies and each origin’s storage from a page that loads nothing, before going to the site', async () => {
		websiteRow.credential = `enc:${JSON.stringify(SAVED)}`;
		await routes.handleStartSignInRoute(request());

		expect(browser.done).toEqual([
			'cookies session',
			'new page route **/*',
			'new page goto https://shop.example.com',
			'new page set device=d-1',
			'new page close',
			'first page goto https://shop.example.com/',
		]);
	});

	test('reuses the browser open already, and opens another where that one was closed by its service', async () => {
		await routes.handleStartSignInRoute(request());
		await routes.handleStartSignInRoute(request());
		expect(backend?.running()).toEqual(['browser-1']);

		await backend?.destroy('browser-1');
		expect((await routes.handleStartSignInRoute(request())).unwrap()).toEqual({session: {controller: 'person', task: null, reason: null}});
		expect(sessions.get('site-1')?.backendRef).toBe('browser-2');
	});

	test('a browser that can’t be reached is closed, and the sign-in reported out of reach', async () => {
		browser.reachable = false;
		expect((await routes.handleStartSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'provider_unreachable'});
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});

	test('Done saves what the browser holds as the connection’s credential, encrypted, and closes the browser', async () => {
		websiteRow.credential = `enc:${JSON.stringify(SAVED)}`;
		websiteRow.credentialRejectedAt = new Date('2026-11-10T00:00:00Z');
		await routes.handleStartSignInRoute(request());
		const connection = (await routes.handleFinishSignInRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'site-1', credential: `enc:${JSON.stringify(SAVED)}`});
		expect(connection).toMatchObject({id: 'site-1', signInNeeded: false});
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({session: null});
	});

	test('Done reads each open page’s own localStorage, keeps partitioned cookies, and keeps what was saved of origins no page is open on', async () => {
		websiteRow.credential = `enc:${JSON.stringify({
			cookies: [],
			origins: [
				{origin: 'https://shop.example.com', localStorage: [{name: 'device', value: 'd-0'}]},
				{origin: 'https://help.shop.example.com', localStorage: [{name: 'seen', value: 'h-1'}]},
			],
		})}`;
		const chips = {
			name: 'embed',
			value: 'e-1',
			domain: 'widgets.example.net',
			path: '/',
			expires: -1,
			httpOnly: false,
			secure: true,
			sameSite: 'None' as const,
			partitionKey: 'https://shop.example.com',
		};
		browser.cookies = [...SAVED.cookies, chips];
		browser.open = [
			{url: 'https://shop.example.com/account', storage: [{name: 'device', value: 'd-1'}]},
			{url: 'about:blank', storage: []},
			{url: 'https://shop.example.com/cart', storage: [{name: 'device', value: 'd-1'}]},
			{url: 'https://login.example.org/sso', storage: null},
		];
		await routes.handleStartSignInRoute(request());
		(await routes.handleFinishSignInRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'site-1',
			credential: `enc:${JSON.stringify({
				cookies: [...SAVED.cookies, chips],
				origins: [
					{origin: 'https://shop.example.com', localStorage: [{name: 'device', value: 'd-1'}]},
					{origin: 'https://help.shop.example.com', localStorage: [{name: 'seen', value: 'h-1'}]},
				],
			})}`,
		});
	});

	test('an origin a page is open on with nothing in its localStorage is saved as empty, not as it was', async () => {
		websiteRow.credential = `enc:${JSON.stringify(SAVED)}`;
		browser.open = [{url: 'https://shop.example.com/', storage: []}];
		await routes.handleStartSignInRoute(request());
		(await routes.handleFinishSignInRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'site-1',
			credential: `enc:${JSON.stringify({cookies: SAVED.cookies, origins: [{origin: 'https://shop.example.com', localStorage: []}]})}`,
		});
	});

	test('Done with no sign-in under way, or after the browser closed, saves nothing', async () => {
		expect((await routes.handleFinishSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict'});

		await routes.handleStartSignInRoute(request());
		await backend?.destroy('browser-1');
		expect((await routes.handleFinishSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('Sign in again')});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(sessions.size).toBe(0);
	});

	test('Cancel closes the browser and saves nothing', async () => {
		await routes.handleStartSignInRoute(request());
		(await routes.handleCloseBrowserRoute(request())).unwrap();

		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect((await routes.handleCloseBrowserRoute(request())).isOk()).toBe(true);
	});

	test('a session an agent drives is not the person’s to sign in with', async () => {
		await routes.handleStartSignInRoute(request());
		sessions.set('site-1', {...sessions.get('site-1')!, controller: 'agent'});

		expect((await routes.handleStartSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect((await routes.handleFinishSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict'});
	});

	test('only the connection’s owner opens its browser, not the organization’s owner of one shared with everyone', async () => {
		websiteRow.ownerUserId = 'user-2';
		websiteRow.sharedWithEveryone = true;
		viewer.role = 'owner';

		expect((await routes.handleStartSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'forbidden'});
		expect((await routes.handleGetBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'forbidden'});
		expect(backend?.running()).toEqual([]);
	});

	test('a connection of another integration is not found', async () => {
		getConnectionWithCredential.mockResolvedValueOnce(Ok({...websiteRow, integrationId: 'email'}));
		expect((await routes.handleStartSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'not_found'});
	});
});

describe('closing what was left open', () => {
	test('deleting the connection closes its browser', async () => {
		await routes.handleStartSignInRoute(request());
		(await WEBSITE_INTEGRATION.revoke!.run({id: 'site-1', integrationId: 'website', account: 'shop.example.com', credential: null}, ['site-1'])).unwrap();

		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});

	test('the sweeper closes a sign-in left for half an hour, saving nothing, and leaves a newer one', async () => {
		await routes.handleStartSignInRoute(request());
		await sweepIdleBrowsers(new Date(Date.now() + 29 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 31 * 60_000));
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
		expect(updateConnectionCredential).not.toHaveBeenCalled();
	});
});

describe('a browser an agent handed to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	// The agent's browser for task-1, handed over: the person's, with why, the task still holding it.
	async function handedOver() {
		websiteRow.credential = `enc:${JSON.stringify(SAVED)}`;
		const ref = (await backend!.create({tenant: 'org-1', sessionId: 's-1'})).unwrap();
		const handedAt = new Date(Date.now() - 60_000);
		sessions.set('site-1', {
			id: 's-1',
			orgId: 'org-1',
			connectionId: 'site-1',
			backendId: 'fake',
			backendRef: ref,
			heldByTaskId: 'task-1',
			heldAt: handedAt,
			controller: 'person',
			reason: REASON,
			lastUsedAt: handedAt,
			createdAt: handedAt,
		});
		return handedAt;
	}

	test('is shown with the task that handed it over, by its title, and why', async () => {
		await handedOver();
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			session: {controller: 'person', task: 'Order the blue socks', reason: REASON},
		});
	});

	test('an agent’s browser is shown with its task, and no reason', async () => {
		await handedOver();
		sessions.set('site-1', {...sessions.get('site-1')!, controller: 'agent', reason: null});
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toMatchObject({session: {controller: 'agent', task: 'Order the blue socks', reason: null}});
	});

	test('Done saves what the browser holds of the sign-in and gives it back to the agent, open as the person left it', async () => {
		const handedAt = await handedOver();
		const renewed = [{...SAVED.cookies[0]!, value: 'renewed'}];
		browser.cookies = renewed;
		const connection = (await routes.handleFinishSignInRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'site-1', credential: `enc:${JSON.stringify({cookies: renewed, origins: SAVED.origins})}`});
		expect(connection).toMatchObject({id: 'site-1', signInNeeded: false});
		expect(sessions.get('site-1')).toMatchObject({controller: 'agent', reason: null, heldByTaskId: 'task-1'});
		expect(sessions.get('site-1')!.lastUsedAt > handedAt).toBe(true);
		expect(backend?.running()).toEqual(['browser-1']);
		expect(browser.done).toEqual([]);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toMatchObject({session: {controller: 'agent', reason: null}});
	});

	test('Done once the browser was closed by its service saves nothing, and says the agent opens another', async () => {
		await handedOver();
		await backend?.destroy('browser-1');
		expect((await routes.handleFinishSignInRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('the agent opens another')});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(sessions.size).toBe(0);
	});

	test('closing it saves its sign-in, as the agent’s own close does, and closes it', async () => {
		await handedOver();
		(await routes.handleCloseBrowserRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});

	test('the sweeper leaves it for half an hour, then saves its sign-in and closes it', async () => {
		await handedOver();
		await sweepIdleBrowsers(new Date(Date.now() + 28 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 30 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});
});

import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError, Experiment} from '@proxy/utils';
import type {BrowserSessionRow} from '@proxy/db/browser-session';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

/**
 * Making a browser profile and opening its browser to sign in to sites in it, on the fake browser
 * backend, with the database's rows kept in memory and Playwright stood in for by a browser that
 * records what was done in it.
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

const profileRow = {
	id: 'profile-1',
	integrationId: 'browser',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [],
	account: 'Workspace',
	createdAt: new Date('2026-11-01T00:00:00Z'),
	tools: null,
	name: 'Shopping' as string | null,
	defaults: [],
	credential: null as string | null,
	credentialRejectedAt: null as Date | null,
};

const getConnectionWithCredential = mock(async () => Ok({...profileRow}));
const createConnection = mock(async (data: {account: string; ownerUserId: string; sharedWithEveryone: boolean; name?: string; defaults?: string[]}) =>
	Ok({...profileRow, ...data, defaults: (data.defaults ?? []).map((actionId) => ({actionId})), credential: undefined}),
);
const updateConnectionCredential = mock(async () => Ok(true));

mock.module('@proxy/db/connection', () => ({
	getConnectionWithCredential,
	getConnectionWithCredentialById: getConnectionWithCredential,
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

// No blob is made here: the store is there only as what the profile's tools import.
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
	// What the person left open, and the cookies the browser has; with no page at all, how many
	// were opened.
	open: [] as OpenPage[],
	pageless: false,
	opened: 0,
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
	pages: () => {
		if (browser.pageless) {
			return [];
		}
		return browser.open.length === 0 ? [page('first page')] : browser.open.map((open, index) => page(index === 0 ? 'first page' : `page ${index + 1}`, open));
	},
	newPage: async () => {
		browser.opened += 1;
		return page('new page');
	},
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
const {BROWSER_INTEGRATION} = await import('./integration');

function request(body: unknown = {}, connectionId = 'profile-1') {
	return {user: {userId: 'user-1', email: 'alex@example.com', experiments: []}, params: {org: 'org-1', connectionId}, body} as never;
}

beforeEach(() => {
	mock.clearAllMocks();
	sessions.clear();
	backend = fakeBrowserBackend();
	viewer.experiments = ['browser'];
	viewer.role = 'member';
	profileRow.ownerUserId = 'user-1';
	profileRow.sharedWithEveryone = false;
	profileRow.credential = null;
	profileRow.credentialRejectedAt = null;
	browser.reachable = true;
	browser.connectedTo = [];
	browser.done = [];
	browser.disconnected = 0;
	browser.pageless = false;
	browser.opened = 0;
	browser.open = [{url: 'https://shop.example.com/account', storage: SAVED.origins[0]!.localStorage}];
	browser.cookies = SAVED.cookies;
});

describe('making a profile', () => {
	test('makes one by the name given, the person’s own, called by the organization’s name, signed in nowhere, its pages read and acted on by agents', async () => {
		const made = (await routes.handleCreateProfileRoute(request({name: ' Shopping '}))).unwrap();

		expect(createConnection).toHaveBeenCalledWith({
			orgId: 'org-1',
			ownerUserId: 'user-1',
			sharedWithEveryone: false,
			integrationId: 'browser',
			account: 'Workspace',
			name: 'Shopping',
			defaults: ['read', 'act'],
		});
		expect(made).toMatchObject({integrationId: 'browser', name: 'Shopping', signInNeeded: false, builtIn: false, defaults: ['read', 'act']});
	});

	test('makes one every member’s, shared', async () => {
		(await routes.handleCreateProfileRoute(request({name: 'Team', shared: true}))).unwrap();
		expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({sharedWithEveryone: true, name: 'Team'}));
	});

	test('needs a name', async () => {
		expect((await routes.handleCreateProfileRoute(request({name: '  '}))).unwrapErr()).toMatchObject({kind: 'parse_error'});
		expect(createConnection).not.toHaveBeenCalled();
	});

	test('is not offered without the experiment, or without a browser backend', async () => {
		viewer.experiments = [];
		expect((await routes.handleCreateProfileRoute(request({name: 'Shopping'}))).unwrapErr()).toMatchObject({kind: 'unavailable'});

		viewer.experiments = ['browser'];
		backend = null;
		expect((await routes.handleCreateProfileRoute(request({name: 'Shopping'}))).unwrapErr()).toMatchObject({kind: 'unavailable'});
		expect(createConnection).not.toHaveBeenCalled();
	});
});

describe('the person’s browser', () => {
	test('opens a browser for the person on its blank page, going nowhere, and shows them its live view', async () => {
		const view = (await routes.handleOpenBrowserRoute(request())).unwrap();

		expect(view).toEqual({session: {controller: 'person', task: null, reason: null}});
		expect(backend?.running()).toEqual(['browser-1']);
		expect(sessions.get('profile-1')).toMatchObject({orgId: 'org-1', backendId: 'fake', backendRef: 'browser-1', controller: 'person'});
		expect(browser.connectedTo).toEqual(['wss://browsers.test/browser-1']);
		expect(browser.done).toEqual([]);
		expect(browser.opened).toBe(0);
		expect(browser.disconnected).toBe(1);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual(view);
	});

	test('a browser with no page is given a blank one, for the live view to show', async () => {
		browser.pageless = true;
		(await routes.handleOpenBrowserRoute(request())).unwrap();
		expect(browser.opened).toBe(1);
		expect(browser.done).toEqual([]);
	});

	test('opening it again restores what was kept, the cookies and each origin’s storage from a page that loads nothing, and goes nowhere', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		await routes.handleOpenBrowserRoute(request());

		expect(browser.done).toEqual(['cookies session', 'new page route **/*', 'new page goto https://shop.example.com', 'new page set device=d-1', 'new page close']);
	});

	test('a profile whose sign-ins can’t be read any more opens empty', async () => {
		profileRow.credential = 'enc:not json';
		expect((await routes.handleOpenBrowserRoute(request())).isOk()).toBe(true);
		expect(browser.done).toEqual([]);
	});

	test('reuses the browser open already, and opens another where that one was closed by its service', async () => {
		await routes.handleOpenBrowserRoute(request());
		await routes.handleOpenBrowserRoute(request());
		expect(backend?.running()).toEqual(['browser-1']);

		await backend?.destroy('browser-1');
		expect((await routes.handleOpenBrowserRoute(request())).unwrap()).toEqual({session: {controller: 'person', task: null, reason: null}});
		expect(sessions.get('profile-1')?.backendRef).toBe('browser-2');
	});

	test('a browser that can’t be reached is closed, and the sign-in reported out of reach', async () => {
		browser.reachable = false;
		expect((await routes.handleOpenBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'provider_unreachable'});
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});

	test('Done saves what the browser holds as the connection’s credential, encrypted, and closes the browser', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		profileRow.credentialRejectedAt = new Date('2026-11-10T00:00:00Z');
		await routes.handleOpenBrowserRoute(request());
		const connection = (await routes.handleFinishBrowserRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify(SAVED)}`});
		expect(connection).toMatchObject({id: 'profile-1', signInNeeded: false});
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({session: null});
	});

	test('Done reads each open page’s own localStorage, keeps partitioned cookies, and keeps what was saved of origins no page is open on', async () => {
		profileRow.credential = `enc:${JSON.stringify({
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
		await routes.handleOpenBrowserRoute(request());
		(await routes.handleFinishBrowserRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'profile-1',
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
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		browser.open = [{url: 'https://shop.example.com/', storage: []}];
		await routes.handleOpenBrowserRoute(request());
		(await routes.handleFinishBrowserRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'profile-1',
			credential: `enc:${JSON.stringify({cookies: SAVED.cookies, origins: [{origin: 'https://shop.example.com', localStorage: []}]})}`,
		});
	});

	test('Done with no browser open, or after it closed, saves nothing', async () => {
		expect((await routes.handleFinishBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict'});

		await routes.handleOpenBrowserRoute(request());
		await backend?.destroy('browser-1');
		expect((await routes.handleFinishBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('Open it again')});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(sessions.size).toBe(0);
	});

	test('closing the browser the person opened saves what it holds, as every close does', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		await routes.handleOpenBrowserRoute(request());
		(await routes.handleCloseBrowserRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify(SAVED)}`});
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
		expect((await routes.handleCloseBrowserRoute(request())).isOk()).toBe(true);
	});

	test('a session an agent drives is not the person’s to open', async () => {
		await routes.handleOpenBrowserRoute(request());
		sessions.set('profile-1', {...sessions.get('profile-1')!, controller: 'agent'});

		expect((await routes.handleOpenBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect((await routes.handleFinishBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict'});
	});

	test('only the connection’s owner opens its browser, not the organization’s owner of one shared with everyone', async () => {
		profileRow.ownerUserId = 'user-2';
		profileRow.sharedWithEveryone = true;
		viewer.role = 'owner';

		expect((await routes.handleOpenBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'forbidden'});
		expect((await routes.handleGetBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'forbidden'});
		expect(backend?.running()).toEqual([]);
	});

	test('a connection of another integration is not found', async () => {
		getConnectionWithCredential.mockResolvedValueOnce(Ok({...profileRow, integrationId: 'email'}));
		expect((await routes.handleOpenBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'not_found'});
	});
});

describe('closing what was left open', () => {
	test('deleting the connection closes its browser', async () => {
		await routes.handleOpenBrowserRoute(request());
		(await BROWSER_INTEGRATION.revoke!.run({id: 'profile-1', integrationId: 'browser', account: 'Workspace', credential: null}, ['profile-1'])).unwrap();

		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});

	test('the sweeper closes a browser the person left for half an hour, saving what it holds, and leaves a newer one', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		await routes.handleOpenBrowserRoute(request());
		await sweepIdleBrowsers(new Date(Date.now() + 29 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 31 * 60_000));
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify(SAVED)}`});
	});
});

describe('a browser an agent handed to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	// The agent's browser for task-1, handed over: the person's, with why, the task still holding it.
	async function handedOver() {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		const ref = (await backend!.create({tenant: 'org-1', sessionId: 's-1'})).unwrap();
		const handedAt = new Date(Date.now() - 60_000);
		sessions.set('profile-1', {
			id: 's-1',
			orgId: 'org-1',
			connectionId: 'profile-1',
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
		sessions.set('profile-1', {...sessions.get('profile-1')!, controller: 'agent', reason: null});
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toMatchObject({session: {controller: 'agent', task: 'Order the blue socks', reason: null}});
	});

	test('Done saves what the browser holds and gives it back to the agent, open as the person left it', async () => {
		const handedAt = await handedOver();
		const renewed = [{...SAVED.cookies[0]!, value: 'renewed'}];
		browser.cookies = renewed;
		const connection = (await routes.handleFinishBrowserRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify({cookies: renewed, origins: SAVED.origins})}`});
		expect(connection).toMatchObject({id: 'profile-1', signInNeeded: false});
		expect(sessions.get('profile-1')).toMatchObject({controller: 'agent', reason: null, heldByTaskId: 'task-1'});
		expect(sessions.get('profile-1')!.lastUsedAt > handedAt).toBe(true);
		expect(backend?.running()).toEqual(['browser-1']);
		expect(browser.done).toEqual([]);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toMatchObject({session: {controller: 'agent', reason: null}});
	});

	test('Done once the browser was closed by its service saves nothing, and says the agent opens another', async () => {
		await handedOver();
		await backend?.destroy('browser-1');
		expect((await routes.handleFinishBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('the agent opens another')});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(sessions.size).toBe(0);
	});

	test('closing it saves what it holds, as the agent’s own close does, and closes it', async () => {
		await handedOver();
		(await routes.handleCloseBrowserRoute(request())).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});

	test('the sweeper leaves it for half an hour, then saves what it holds and closes it', async () => {
		await handedOver();
		await sweepIdleBrowsers(new Date(Date.now() + 28 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 30 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend?.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});
});

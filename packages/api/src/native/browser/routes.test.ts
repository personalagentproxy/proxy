import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError, Experiment} from '@proxy/utils';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

import {EGRESS_OFFLINE_MESSAGE} from '@proxy/contracts/egress';

import {fakeBrowserRows, fakeRemoteBrowsers} from './fake-browser';

/**
 * Opening browsers of the person's own browser profile to sign in to sites in them, on the fake
 * browser backend, with the database's rows kept in memory and Playwright stood in for by browsers
 * that keep their tabs and record what was done in them (fake-browser.ts).
 */

const rows = fakeBrowserRows();
mock.module('@proxy/db/browser-session', () => rows.module);

mock.module('@proxy/db/task', () => ({
	getHoldingTask: async (_orgId: string, taskId: string) => Ok(taskId === 'task-1' ? {id: 'task-1', parentId: null, title: 'Order the blue socks', lastActiveAt: new Date(), finishedAt: null} : null),
}));

// What each thread waiting on a tab was woken with, by its id.
const woken: Array<{threadId: string; text: string}> = [];
mock.module('@proxy/db/harness', () => ({
	getTaskThread: async () => Ok(null),
	wakeThread: async (threadId: string, text: string) => {
		woken.push({threadId, text});
		return Ok(true);
	},
}));

const profileRow = {
	id: 'profile-1',
	integrationId: 'browser',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [] as Array<{userId: string}>,
	account: 'Workspace',
	createdAt: new Date('2026-11-01T00:00:00Z'),
	tools: null,
	name: null,
	defaults: [],
	credential: null,
	credentialRejectedAt: null,
};

// Whether the viewer sees the profile at all; one they don't isn't found.
let seesProfile = true;
const getConnectionWithCredential = mock(async () => Ok(seesProfile ? {...profileRow} : null));
mock.module('@proxy/db/connection', () => ({getConnectionWithCredential}));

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

const SAVED = {
	cookies: [{name: 'session', value: 'abc', domain: '.shop.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const}],
	origins: [{origin: 'https://shop.example.com', localStorage: [{name: 'device', value: 'd-1'}]}],
};

const remote = fakeRemoteBrowsers();
mock.module('playwright-core', () => ({chromium: remote.chromium}));

const routes = await import('./routes');
const {sweepIdleBrowsers} = await import('./sweeper');
const {BROWSER_INTEGRATION} = await import('./integration');
const {reachShownTab, shownTab} = await import('./sessions');

function request(body: unknown = {}, connectionId = 'profile-1', tabId?: string) {
	return {user: {userId: 'user-1', email: 'alex@example.com', experiments: []}, params: {org: 'org-1', connectionId, ...(tabId === undefined ? {} : {tabId})}, body} as never;
}

// Where the browser the backend made `n`th is reached.
const cdp = (n: number) => `wss://browsers.test/browser-${n}`;

// A blank browser of the person's own, as they are shown it.
const ownView = (id: string, computer: string | null = null) => ({id, controller: 'person' as const, agentsTab: false, task: null, reason: null, url: '', title: '', asleep: false, computer});

// Where the profile's browsers reach the web from, as the page is told where it browses from the cloud.
const FROM_CLOUD = {offered: true, on: false, computers: []};

// The profile's browsers, as their rows have them.
const browsers = () => rows.ofProfile('profile-1');

// A tab's row changed, as time passing would.
const setBrowserRow = (id: string, change: object) => rows.browsers.set(id, {...rows.browsers.get(id)!, ...change});

// What was done in the browsers that the person did: restoring, opening and closing tabs.
const done = () => remote.state.done;

// Sign-ins as the readable stand-in for encryption stores them.
const savedAs = (snapshot: object) => `enc:${JSON.stringify(snapshot)}`;

// task-1's browser, started by an agent, at `url`: handed to the person with `reason`.
async function tasksBrowser(url: string, reason: string | null = null) {
	rows.credentials.set('profile-1', savedAs(SAVED));
	const {ref} = (await backend!.create({tenant: 'org-1', sessionId: 's-1'})).unwrap();
	const browser = remote.remoteAt(`wss://browsers.test/${ref}`);
	const [first] = browser.tabs;
	first!.url = url;
	first!.title = 'Your cart';
	first!.storage = SAVED.origins[0]!.localStorage;
	browser.cookies = SAVED.cookies;
	const row = (
		await rows.module.createBrowser({
			id: 's-1',
			orgId: 'org-1',
			connectionId: 'profile-1',
			agentId: 'agent-1',
			taskId: 'task-1',
			threadId: null,
			controller: 'agent',
			backendId: 'fake',
			backendRef: ref,
			targetId: first!.targetId,
			synced: savedAs(SAVED),
		})
	).unwrap();
	const at = {...row, url, title: 'Your cart'};
	rows.browsers.set(row.id, at);
	if (reason === null) {
		return at;
	}
	const handed = {...at, controller: 'person' as const, reason, lastUsedAt: new Date(Date.now() - 60_000)};
	rows.browsers.set(row.id, handed);
	return handed;
}

beforeEach(() => {
	mock.clearAllMocks();
	rows.clear();
	remote.clear();
	backend = fakeBrowserBackend();
	viewer.experiments = ['browser'];
	seesProfile = true;
	woken.length = 0;
	profileRow.ownerUserId = 'user-1';
});

describe('browsing from the owner’s computer', () => {
	const MAC = {id: '0b6b3a52-3d0e-4f1c-9a43-6f1b2c3d4e5f', name: 'Dana’s MacBook'};
	const STUDIO = {id: '5f4e3d2c-1b6f-4a34-8c1e-0d3a5b2c6b0b', name: 'Studio'};

	test('is off to start with, the owner’s computers online listed', async () => {
		backend?.attach('user-1', MAC);
		expect((await routes.handleGetBrowserRoute(request())).unwrap().egress).toEqual({offered: true, on: false, computers: [MAC]});
	});

	test('turned on, starts each browser going out through the computer claimed last, and shows it', async () => {
		backend?.attach('user-1', STUDIO);
		backend?.attach('user-1', MAC);
		expect((await routes.handleSetBrowserEgressRoute(request({on: true}))).unwrap()).toEqual({offered: true, on: true, computers: [MAC, STUDIO]});

		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		expect(browsers()).toEqual([expect.objectContaining({egressDeviceId: MAC.id, egressDeviceName: MAC.name})]);
		expect((await routes.handleGetBrowserRoute(request())).unwrap().tabs).toEqual([ownView(opened.id, MAC.name)]);
	});

	test('a tab put to sleep forgets its computer, and opened again goes out through the one claimed last then', async () => {
		backend?.attach('user-1', MAC);
		(await routes.handleSetBrowserEgressRoute(request({on: true}))).unwrap();
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();

		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(rows.browsers.get(opened.id)).toMatchObject({state: 'asleep', egressDeviceId: null, egressDeviceName: null});

		backend?.attach('user-1', STUDIO);
		expect((await reachShownTab(profileRow, opened.id)).isOk()).toBe(true);
		expect(rows.browsers.get(opened.id)).toMatchObject({state: 'running', egressDeviceId: STUDIO.id, egressDeviceName: STUDIO.name});
	});

	test('with none of the owner’s computers online, starts no browser, and says what to do', async () => {
		(await routes.handleSetBrowserEgressRoute(request({on: true}))).unwrap();
		expect((await routes.handleOpenTabRoute(request())).unwrapErr()).toMatchObject({kind: 'unavailable', message: EGRESS_OFFLINE_MESSAGE});
		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});

	test('turned off again, browses from the cloud', async () => {
		(await routes.handleSetBrowserEgressRoute(request({on: true}))).unwrap();
		expect((await routes.handleSetBrowserEgressRoute(request({on: false}))).unwrap()).toEqual(FROM_CLOUD);
		(await routes.handleOpenTabRoute(request())).unwrap();
		expect(browsers()).toEqual([expect.objectContaining({egressDeviceId: null, egressDeviceName: null})]);
	});

	test('can’t be turned on where the backend can’t, but can be turned off', async () => {
		const {egress: _egress, ...without} = fakeBrowserBackend();
		backend = {...without, running: () => [], attach: () => undefined, detach: () => undefined};
		expect((await routes.handleSetBrowserEgressRoute(request({on: true}))).unwrapErr()).toMatchObject({kind: 'unavailable'});
		expect((await routes.handleSetBrowserEgressRoute(request({on: false}))).unwrap()).toEqual({offered: false, on: false, computers: []});
	});

	test('is only the owner’s to set', async () => {
		profileRow.ownerUserId = 'user-2';
		expect((await routes.handleSetBrowserEgressRoute(request({on: true}))).unwrapErr()).toMatchObject({kind: 'not_found'});
		expect(rows.fromComputer.size).toBe(0);
	});

	test('refuses a body that says neither', async () => {
		expect((await routes.handleSetBrowserEgressRoute(request({on: 'yes'}))).unwrapErr()).toMatchObject({kind: 'parse_error'});
	});
});

describe('the person’s own browsers', () => {
	test('opens one on a blank page, its first tab, going nowhere', async () => {
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();

		expect(backend?.running()).toEqual(['browser-1']);
		expect(browsers()).toEqual([expect.objectContaining({id: opened.id, orgId: 'org-1', taskId: null, controller: 'person', backendId: 'fake', backendRef: 'browser-1', targetId: 'T1-0'})]);
		expect(done()).toEqual([]);
		expect(remote.state.connectedTo.every((url) => url === cdp(1))).toBe(true);
		expect(remote.state.disconnected).toBe(remote.state.connectedTo.length);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: [ownView(opened.id)], egress: FROM_CLOUD});
	});

	test('another starts another browser', async () => {
		const first = (await routes.handleOpenTabRoute(request())).unwrap();
		const second = (await routes.handleOpenTabRoute(request())).unwrap();

		expect(backend?.running()).toEqual(['browser-1', 'browser-2']);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: [ownView(first.id), ownView(second.id)], egress: FROM_CLOUD});
	});

	test('a new browser has what was kept restored into it, the cookies and each origin’s storage from a page that loads nothing', async () => {
		rows.credentials.set('profile-1', savedAs(SAVED));
		await routes.handleOpenTabRoute(request());

		expect(done()).toEqual(['cookies session', 'open T1-1', 'T1-1 route **/*', 'T1-1 goto https://shop.example.com', 'T1-1 set device=d-1', 'T1-1 close']);
		expect(browsers()).toEqual([expect.objectContaining({targetId: 'T1-0'})]);
	});

	test('a profile whose sign-ins can’t be read any more opens empty', async () => {
		rows.credentials.set('profile-1', 'enc:not json');
		expect((await routes.handleOpenTabRoute(request())).isOk()).toBe(true);
		expect(done()).toEqual([]);
	});

	test('one whose browser the service ended stays listed, and opens again in a new browser as the person comes to it', async () => {
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		await backend?.destroy('browser-1');
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: [ownView(opened.id)], egress: FROM_CLOUD});

		expect((await reachShownTab(profileRow, opened.id)).isOk()).toBe(true);
		expect(backend?.running()).toEqual(['browser-2']);
		expect(browsers()).toEqual([expect.objectContaining({id: opened.id, state: 'running', backendRef: 'browser-2'})]);
	});

	test('one that can’t be reached is closed, and reported out of reach', async () => {
		rows.credentials.set('profile-1', savedAs(SAVED));
		remote.state.reachable = false;
		expect((await routes.handleOpenTabRoute(request())).unwrapErr()).toMatchObject({kind: 'provider_unreachable'});
		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});

	test('Done saves what the browser changed of the sign-ins as the connection’s credential, encrypted, and closes it', async () => {
		rows.credentials.set('profile-1', savedAs(SAVED));
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		const bank = {...SAVED.cookies[0]!, name: 'bank', domain: '.bank.example.org'};
		remote.remoteAt(cdp(1)).cookies = [...SAVED.cookies, bank];
		(await routes.handleFinishTabRoute(request({}, 'profile-1', opened.id))).unwrap();

		expect(rows.saved).toEqual([savedAs({cookies: [...SAVED.cookies, bank], origins: SAVED.origins})]);
		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: [], egress: FROM_CLOUD});
	});

	test('Done reads each open page’s own localStorage, keeps partitioned cookies, and leaves origins no page is open on as saved', async () => {
		rows.credentials.set(
			'profile-1',
			savedAs({
				cookies: [],
				origins: [
					{origin: 'https://shop.example.com', localStorage: [{name: 'device', value: 'd-0'}]},
					{origin: 'https://help.shop.example.com', localStorage: [{name: 'seen', value: 'h-1'}]},
				],
			}),
		);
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
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		const browser = remote.remoteAt(cdp(1));
		browser.cookies = [...SAVED.cookies, chips];
		browser.tabs = [
			{targetId: 'T1-0', url: 'https://shop.example.com/account', title: '', storage: [{name: 'device', value: 'd-1'}]},
			{targetId: 'X-1', url: 'about:blank', title: '', storage: []},
			{targetId: 'X-2', url: 'https://shop.example.com/cart', title: '', storage: [{name: 'device', value: 'd-1'}]},
			{targetId: 'X-3', url: 'https://login.example.org/sso', title: '', storage: null},
		];
		(await routes.handleFinishTabRoute(request({}, 'profile-1', opened.id))).unwrap();

		expect(rows.saved).toEqual([
			savedAs({
				cookies: [...SAVED.cookies, chips],
				origins: [
					{origin: 'https://shop.example.com', localStorage: [{name: 'device', value: 'd-1'}]},
					{origin: 'https://help.shop.example.com', localStorage: [{name: 'seen', value: 'h-1'}]},
				],
			}),
		]);
	});

	test('an item a page open on its origin no longer has is gone, and the origin with it once it has none', async () => {
		rows.credentials.set('profile-1', savedAs(SAVED));
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		remote.remoteAt(cdp(1)).tabs[0]!.url = 'https://shop.example.com/';
		(await routes.handleFinishTabRoute(request({}, 'profile-1', opened.id))).unwrap();

		expect(rows.saved).toEqual([savedAs({cookies: SAVED.cookies, origins: []})]);
	});

	test('Done with no tab open is refused; with its browser ended meanwhile, or the tab asleep, closes it, saving nothing more', async () => {
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', 'tab-1'))).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab was closed.'});

		const ended = (await routes.handleOpenTabRoute(request())).unwrap();
		await backend?.destroy('browser-1');
		(await routes.handleFinishTabRoute(request({}, 'profile-1', ended.id))).unwrap();
		expect(rows.saved).toEqual([]);
		expect(rows.browsers.size).toBe(0);

		const asleep = (await routes.handleOpenTabRoute(request())).unwrap();
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(rows.saved).toHaveLength(1);
		(await routes.handleFinishTabRoute(request({}, 'profile-1', asleep.id))).unwrap();
		expect(rows.saved).toHaveLength(1);
		expect(rows.browsers.size).toBe(0);
		expect(backend?.running()).toEqual([]);
	});

	test('closing one saves what it changed of the sign-ins, as every close does; one closed already is said to be', async () => {
		rows.credentials.set('profile-1', savedAs(SAVED));
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		remote.remoteAt(cdp(1)).cookies = [];
		(await routes.handleCloseTabRoute(request({}, 'profile-1', opened.id))).unwrap();

		expect(rows.saved).toEqual([savedAs({cookies: [], origins: SAVED.origins})]);
		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
		expect((await routes.handleCloseTabRoute(request({}, 'profile-1', opened.id))).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab was closed.'});
	});

	test('a task’s browser is shown as in use, its task named, and is not the person’s to finish or close', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		const own = (await routes.handleOpenTabRoute(request())).unwrap();

		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			tabs: [
				{id: agents.id, controller: 'agent', agentsTab: true, task: 'Order the blue socks', reason: null, url: 'https://shop.example.com/cart', title: 'Your cart', asleep: false, computer: null},
				ownView(own.id),
			],
			egress: FROM_CLOUD,
		});
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', agents.id))).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect((await routes.handleCloseTabRoute(request({}, 'profile-1', agents.id))).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect(rows.saved).toEqual([]);
		expect(browsers()).toHaveLength(2);
	});

	test('Skip is refused on one: there is no agent’s step in it to skip', async () => {
		const {id} = (await routes.handleOpenTabRoute(request())).unwrap();
		expect((await routes.handleSkipTabRoute(request({}, 'profile-1', id))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('no step of an agent’s')});
		expect(rows.browsers.get(id)).toMatchObject({controller: 'person'});
		expect(backend?.running()).toEqual(['browser-1']);
	});

	test('a connection of another integration is not found', async () => {
		getConnectionWithCredential.mockResolvedValueOnce(Ok({...profileRow, integrationId: 'email'}));
		expect((await routes.handleOpenTabRoute(request())).unwrapErr()).toMatchObject({kind: 'not_found'});
	});

	test('is not offered without the experiment, or without a browser backend', async () => {
		viewer.experiments = [];
		expect((await routes.handleOpenTabRoute(request())).unwrapErr()).toMatchObject({kind: 'unavailable'});
		expect(backend?.running()).toEqual([]);
	});
});

describe('another member’s profile', () => {
	test('is not found, even where they see it, nor is anything opened in it', async () => {
		profileRow.ownerUserId = 'user-2';
		for (const sees of [true, false]) {
			seesProfile = sees;
			expect((await routes.handleOpenTabRoute(request())).unwrapErr()).toMatchObject({kind: 'not_found'});
			expect((await routes.handleGetBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'not_found'});
			expect((await routes.handleTakeTabRoute(request({}, 'profile-1', 'tab-1'))).unwrapErr()).toMatchObject({kind: 'not_found'});
			expect((await routes.handleFinishTabRoute(request({}, 'profile-1', 'tab-1'))).unwrapErr()).toMatchObject({kind: 'not_found'});
			expect((await routes.handleCloseTabRoute(request({}, 'profile-1', 'tab-1'))).unwrapErr()).toMatchObject({kind: 'not_found'});
		}
		expect(backend?.running()).toEqual([]);
	});
});

describe('closing what was left open', () => {
	test('deleting the connection closes every browser of it, saving nothing', async () => {
		await tasksBrowser('https://shop.example.com/cart');
		await routes.handleOpenTabRoute(request());
		(await BROWSER_INTEGRATION.revoke!.run({id: 'profile-1', integrationId: 'browser', account: 'Workspace', credential: null}, ['profile-1'])).unwrap();

		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
		expect(rows.saved).toEqual([]);
	});

	test('the sweeper puts a tab the person left for 5 minutes to sleep, saving what it changed of the sign-ins, listed as asleep at its page', async () => {
		rows.credentials.set('profile-1', savedAs(SAVED));
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		remote.remoteAt(cdp(1)).tabs[0]!.url = 'https://shop.example.com/account';
		await sweepIdleBrowsers(new Date(Date.now() + 4 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(backend?.running()).toEqual([]);
		expect(rows.saved).toHaveLength(1);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			tabs: [{...ownView(opened.id), url: 'https://shop.example.com/account', asleep: true}],
			egress: FROM_CLOUD,
		});

		expect((await reachShownTab(profileRow, opened.id)).isOk()).toBe(true);
		expect(backend?.running()).toEqual(['browser-2']);
		expect(done()).toContain('T2-0 goto https://shop.example.com/account');
	});
});

describe('a browser an agent handed to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	test('Done saves what it changed of the sign-ins and gives it back to the agent, open as the person left it', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
		const renewed = [{...SAVED.cookies[0]!, value: 'renewed'}];
		remote.remoteAt(cdp(1)).cookies = renewed;
		(await routes.handleFinishTabRoute(request({}, 'profile-1', handed.id))).unwrap();

		expect(rows.saved).toEqual([savedAs({cookies: renewed, origins: SAVED.origins})]);
		expect(rows.browsers.get(handed.id)).toMatchObject({controller: 'agent', reason: null, taskId: 'task-1'});
		expect(rows.browsers.get(handed.id)!.lastUsedAt > handed.lastUsedAt).toBe(true);
		expect(backend?.running()).toEqual(['browser-1']);
		expect(done()).toEqual([]);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toMatchObject({tabs: [{controller: 'agent', reason: null}]});
	});

	test('given back as it is closed, in two windows at once, it is one or the other, never closed under the agent', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
		const [givenBack, closed] = await Promise.all([routes.handleFinishTabRoute(request({}, 'profile-1', handed.id)), routes.handleCloseTabRoute(request({}, 'profile-1', handed.id))]);

		expect(givenBack.isOk()).toBe(true);
		expect(closed.unwrapErr()).toMatchObject({kind: 'conflict', message: 'The agent has the tab again.'});
		expect(rows.browsers.get(handed.id)).toMatchObject({controller: 'agent'});
		expect(backend?.running()).toEqual(['browser-1']);
	});

	test('closing it saves what it changed of the sign-ins, as the agent’s own close does, and closes it', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
		(await routes.handleCloseTabRoute(request({}, 'profile-1', handed.id))).unwrap();

		expect(rows.saved).toHaveLength(1);
		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});

	test('the sweeper leaves it for 5 minutes, then saves what it changed of the sign-ins and puts it to sleep, still the person’s', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
		await sweepIdleBrowsers(new Date(Date.now() + 3 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 5 * 60_000));
		expect(rows.saved).toHaveLength(1);
		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.get(handed.id)).toMatchObject({controller: 'person', reason: REASON, state: 'asleep', url: 'https://shop.example.com/cart'});
	});

	test('opening its live view is a use, so the sweeper leaves it however long the person watches first', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
		setBrowserRow(handed.id, {lastUsedAt: new Date(Date.now() - 4 * 60_000)});
		(await reachShownTab(profileRow, handed.id)).unwrap();

		await sweepIdleBrowsers(new Date(Date.now() + 2 * 60_000));
		expect(rows.browsers.get(handed.id)).toMatchObject({state: 'running'});
		expect(backend?.running()).toEqual(['browser-1']);
	});

	test('Done, Skip and Close each wake the thread waiting on it, saying which', async () => {
		const waiting = async () => {
			const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
			setBrowserRow(handed.id, {wakeThreadId: 'sub-agent-1'});
			return handed.id;
		};
		const told = () => woken.map(({threadId, text}) => `${threadId}: ${text.slice(0, text.indexOf(':'))}`);

		(await routes.handleFinishTabRoute(request({}, 'profile-1', await waiting()))).unwrap();
		expect(told()).toEqual(['sub-agent-1: The person gave tab s-1 back, done with what you handed it to them for']);
		expect(woken[0]?.text).toContain(`“${REASON}”`);

		rows.clear();
		woken.length = 0;
		(await routes.handleSkipTabRoute(request({}, 'profile-1', await waiting()))).unwrap();
		expect(told()).toEqual(['sub-agent-1: The person skipped what you handed tab s-1 to them for, giving it back without doing it']);
		expect(woken[0]?.text).toContain('It wasn’t done.');
		expect(rows.browsers.get('s-1')).toMatchObject({controller: 'agent', reason: null, wakeThreadId: null});

		rows.clear();
		woken.length = 0;
		(await routes.handleCloseTabRoute(request({}, 'profile-1', await waiting()))).unwrap();
		expect(told()).toEqual(['sub-agent-1: The person closed tab s-1, which you had handed to them asking']);
		expect(rows.browsers.size).toBe(0);
	});

	test('given back as it is closed, at once, the thread waiting on it is told once, of what was done', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
		setBrowserRow(handed.id, {wakeThreadId: 'sub-agent-1'});
		await Promise.all([routes.handleFinishTabRoute(request({}, 'profile-1', handed.id)), routes.handleCloseTabRoute(request({}, 'profile-1', handed.id))]);

		expect(woken).toEqual([{threadId: 'sub-agent-1', text: expect.stringContaining('The person gave tab s-1 back')}]);
	});

	test('given back asleep, it is the agent’s again, opening nothing until the agent comes to it', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', REASON);
		await sweepIdleBrowsers(new Date(Date.now() + 5 * 60_000));
		(await routes.handleFinishTabRoute(request({}, 'profile-1', handed.id))).unwrap();

		expect(rows.browsers.get(handed.id)).toMatchObject({controller: 'agent', reason: null, state: 'asleep'});
		expect(backend?.running()).toEqual([]);
		expect(rows.saved).toHaveLength(1);
	});
});

describe('a browser the person takes from an agent', () => {
	const take = (tabId: string) => routes.handleTakeTabRoute(request({}, 'profile-1', tabId));

	test('is theirs at once, with no reason, listed as the agent’s still, its browser as it was', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		setBrowserRow(agents.id, {lastUsedAt: new Date(Date.now() - 4 * 60_000)});
		(await take(agents.id)).unwrap();

		expect(rows.browsers.get(agents.id)).toMatchObject({controller: 'person', reason: null, agentId: 'agent-1', taskId: 'task-1', state: 'running'});
		expect(rows.browsers.get(agents.id)!.lastUsedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			tabs: [
				{id: agents.id, controller: 'person', agentsTab: true, task: 'Order the blue socks', reason: null, url: 'https://shop.example.com/cart', title: 'Your cart', asleep: false, computer: null},
			],
			egress: FROM_CLOUD,
		});
		expect(backend?.running()).toEqual(['browser-1']);
		expect(done()).toEqual([]);
		expect((await shownTab('profile-1', agents.id)).unwrap()).toEqual({kind: 'driven', by: 'person'});
	});

	test('taken twice, or once handed over, is theirs already; closed, or their own, is refused too', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		(await take(agents.id)).unwrap();
		expect((await take(agents.id)).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab is yours already.'});

		const own = (await routes.handleOpenTabRoute(request())).unwrap();
		expect((await take(own.id)).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab is yours already.'});
		expect(rows.browsers.get(own.id)).toMatchObject({controller: 'person', agentId: null});

		expect((await take('tab-1')).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab was closed.'});
	});

	test('one handed over can’t be taken, its reason kept', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', 'Sign in, please.');
		expect((await take(handed.id)).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab is yours already.'});
		expect(rows.browsers.get(handed.id)).toMatchObject({reason: 'Sign in, please.'});
	});

	test('taken at once from two windows, one takes it and the other is told it is theirs already', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		const [first, second] = await Promise.all([take(agents.id), take(agents.id)]);
		expect([first.isOk(), second.isOk()].toSorted()).toEqual([false, true]);
		expect((first.isErr() ? first : second).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab is yours already.'});
	});

	test('asleep, it is taken as it is, and opened again at its page as its live view opens', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		(await take(agents.id)).unwrap();
		expect(rows.browsers.get(agents.id)).toMatchObject({controller: 'person', state: 'asleep'});
		expect(backend?.running()).toEqual([]);

		expect((await reachShownTab(profileRow, agents.id)).unwrap()).toMatchObject({browser: {id: agents.id, controller: 'person', state: 'running'}});
		expect(backend?.running()).toEqual(['browser-2']);
		expect(done()).toContain('T2-0 goto https://shop.example.com/cart');
	});

	test('Done gives it back, saving what it changed of the sign-ins: the agent’s again, unread, its clock restarted', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		(await take(agents.id)).unwrap();
		setBrowserRow(agents.id, {lastUsedAt: new Date(Date.now() - 60_000)});
		const before = rows.browsers.get(agents.id)!.lastUsedAt;
		const renewed = [{...SAVED.cookies[0]!, value: 'renewed'}];
		remote.remoteAt(cdp(1)).cookies = renewed;
		(await routes.handleFinishTabRoute(request({}, 'profile-1', agents.id))).unwrap();

		expect(rows.saved).toEqual([savedAs({cookies: renewed, origins: SAVED.origins})]);
		expect(rows.browsers.get(agents.id)).toMatchObject({controller: 'agent', reason: null, unread: true, state: 'running'});
		expect(rows.browsers.get(agents.id)!.lastUsedAt > before).toBe(true);
		expect(backend?.running()).toEqual(['browser-1']);
		expect((await shownTab('profile-1', agents.id)).unwrap()).toEqual({kind: 'driven', by: 'agent'});
	});

	test('only an explicit close closes it, saving what it changed of the sign-ins', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		(await take(agents.id)).unwrap();
		(await routes.handleCloseTabRoute(request({}, 'profile-1', agents.id))).unwrap();

		expect(rows.saved).toHaveLength(1);
		expect(rows.browsers.size).toBe(0);
		expect(backend?.running()).toEqual([]);
	});

	test('the sweeper puts it to sleep once the person leaves it for 5 minutes, still theirs', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		(await take(agents.id)).unwrap();
		await sweepIdleBrowsers(new Date(Date.now() + 4 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(rows.browsers.get(agents.id)).toMatchObject({controller: 'person', reason: null, state: 'asleep'});
		expect(backend?.running()).toEqual([]);
	});
});

describe('the live view of a tab', () => {
	const ASLEEP = 'The agent’s tab is asleep at “Your cart”, its browser closed. It opens again as the agent goes on in it.';

	test('of one an agent browses in is reached as it runs, said to be the agent’s, and not noted as a use', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		const reached = (await reachShownTab(profileRow, agents.id)).unwrap();

		expect(reached).toMatchObject({cdpUrl: cdp(1), browser: {id: agents.id, controller: 'agent', targetId: agents.targetId}});
		expect(rows.browsers.get(agents.id)!.lastUsedAt).toEqual(agents.lastUsedAt);
		expect(backend?.running()).toEqual(['browser-1']);
		expect((await shownTab('profile-1', agents.id)).unwrap()).toEqual({kind: 'driven', by: 'agent'});
	});

	test('of an agent’s asleep is not opened again, saying it is asleep at its page, nor is one whose browser the service ended', async () => {
		const agents = await tasksBrowser('https://shop.example.com/cart');
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(rows.browsers.get(agents.id)).toMatchObject({state: 'asleep', controller: 'agent'});

		expect((await reachShownTab(profileRow, agents.id)).unwrapErr()).toMatchObject({kind: 'conflict', message: ASLEEP});
		expect((await shownTab('profile-1', agents.id)).unwrap()).toEqual({kind: 'ended', message: ASLEEP});
		expect(backend?.running()).toEqual([]);
		expect(rows.browsers.get(agents.id)).toMatchObject({state: 'asleep'});

		const ended = await tasksBrowser('https://shop.example.com/cart');
		await backend?.destroy('browser-2');
		expect((await reachShownTab(profileRow, ended.id)).unwrapErr()).toMatchObject({kind: 'conflict', message: ASLEEP});
		expect(backend?.running()).toEqual([]);
	});

	test('ends as an agent’s is closed, and goes on, watched, as one handed over is given back', async () => {
		const handed = await tasksBrowser('https://shop.example.com/cart', 'Sign in, please.');
		expect((await shownTab('profile-1', handed.id)).unwrap()).toEqual({kind: 'driven', by: 'person'});

		(await routes.handleFinishTabRoute(request({}, 'profile-1', handed.id))).unwrap();
		expect((await shownTab('profile-1', handed.id)).unwrap()).toEqual({kind: 'driven', by: 'agent'});

		rows.browsers.delete(handed.id);
		expect((await shownTab('profile-1', handed.id)).unwrap()).toEqual({kind: 'ended', message: 'The tab was closed.'});
		expect((await reachShownTab(profileRow, handed.id)).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The tab was closed.'});
	});

	test('of the person’s own asleep ends saying so, and is opened again as they open its view', async () => {
		const opened = (await routes.handleOpenTabRoute(request())).unwrap();
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect((await shownTab('profile-1', opened.id)).unwrap()).toEqual({
			kind: 'ended',
			message: 'The tab was put to sleep, left unused for 5 minutes. Open it again to go on from the page it was at.',
		});

		expect((await reachShownTab(profileRow, opened.id)).unwrap()).toMatchObject({browser: {id: opened.id, controller: 'person', state: 'running'}});
		expect((await shownTab('profile-1', opened.id)).unwrap()).toEqual({kind: 'driven', by: 'person'});
	});
});

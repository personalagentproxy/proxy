import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError, Experiment} from '@proxy/utils';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

import {fakeBrowserRows, fakeRemoteBrowsers} from './fake-browser';

/**
 * Making a browser profile and opening tabs of its browser to sign in to sites in them, on the fake
 * browser backend, with the database's rows kept in memory and Playwright stood in for by a browser
 * that keeps its tabs and records what was done in it (fake-browser.ts).
 */

const rows = fakeBrowserRows();
mock.module('@proxy/db/browser-session', () => rows.module);

mock.module('@proxy/db/task', () => ({
	getHoldingTask: async (_orgId: string, taskId: string) => Ok(taskId === 'task-1' ? {id: 'task-1', parentId: null, title: 'Order the blue socks', lastActiveAt: new Date(), finishedAt: null} : null),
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
	name: 'Shopping' as string | null,
	defaults: [],
	credential: null as string | null,
	credentialRejectedAt: null as Date | null,
};

// Whether the viewer uses the profile, their own or shared with them; one they don't isn't found.
let usesProfile = true;
const getConnectionWithCredential = mock(async () => Ok(usesProfile ? {...profileRow} : null));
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

// The organization's members, by their id: the profile's owner, and those it may be shared with.
const MEMBERS: Record<string, string> = {'user-1': 'Alex', 'user-2': 'Dana'};

mock.module('@proxy/db/organization', () => ({
	listMemberNames: async (members: Array<{orgId: string; userId: string}>) => Ok(members.flatMap(({orgId, userId}) => (MEMBERS[userId] === undefined ? [] : [{orgId, userId, name: MEMBERS[userId]}]))),
}));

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
const sessions = await import('./sessions');
const {sweepIdleBrowsers} = await import('./sweeper');
const {BROWSER_INTEGRATION} = await import('./integration');

function request(body: unknown = {}, connectionId = 'profile-1', tabId?: string) {
	return {user: {userId: 'user-1', email: 'alex@example.com', experiments: []}, params: {org: 'org-1', connectionId, ...(tabId === undefined ? {} : {tabId})}, body} as never;
}

const CDP = 'wss://browsers.test/browser-1';

// The tabs of the profile's browser, as their rows have them.
function tabs() {
	const session = rows.session('profile-1');
	return session === null ? [] : rows.tabsOf(session.id);
}

// What was done in the browser that the person did: restoring, opening and closing tabs.
const done = () => remote.state.done;

// A tab of task-1's in the profile's browser, opened by an agent, at `url`: handed to the person with `reason`.
async function tasksTab(url: string, reason: string | null = null) {
	profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
	const ref = (await backend!.create({tenant: 'org-1', sessionId: 's-1'})).unwrap();
	(await rows.module.createBrowserSession({id: 's-1', orgId: 'org-1', connectionId: 'profile-1', backendId: 'fake', backendRef: ref})).unwrap();
	const browser = remote.remoteAt(`wss://browsers.test/${ref}`);
	const [first] = browser.tabs;
	first!.url = url;
	first!.title = 'Your cart';
	first!.storage = SAVED.origins[0]!.localStorage;
	browser.cookies = SAVED.cookies;
	const tab = await rows.record({sessionId: 's-1', targetId: first!.targetId, heldByTaskId: 'task-1', openedByUserId: null, controller: 'agent'});
	if (reason === null) {
		return tab;
	}
	const handedAt = new Date(Date.now() - 60_000);
	rows.tabs.set(tab.id, {...tab, controller: 'person', reason, lastUsedAt: handedAt});
	return rows.tabs.get(tab.id)!;
}

beforeEach(() => {
	mock.clearAllMocks();
	rows.clear();
	remote.clear();
	backend = fakeBrowserBackend();
	viewer.experiments = ['browser'];
	viewer.role = 'member';
	viewer.userId = 'user-1';
	usesProfile = true;
	profileRow.ownerUserId = 'user-1';
	profileRow.sharedWithEveryone = false;
	profileRow.shares = [];
	profileRow.credential = null;
	profileRow.credentialRejectedAt = null;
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

describe('the person’s tabs', () => {
	test('opens a tab of the person’s own on a blank page, starting the browser for it, its first tab, going nowhere', async () => {
		const tab = (await routes.handleOpenTabRoute(request())).unwrap();

		expect(tab).toEqual({id: 'tab-1', controller: 'person', task: null, reason: null, openedBy: {userId: 'user-1', name: 'Alex'}, url: 'about:blank', title: ''});
		expect(backend?.running()).toEqual(['browser-1']);
		expect(rows.session('profile-1')).toMatchObject({orgId: 'org-1', backendId: 'fake', backendRef: 'browser-1'});
		expect(tabs()).toEqual([expect.objectContaining({targetId: 'T1-0', heldByTaskId: null, openedByUserId: 'user-1', controller: 'person'})]);
		expect(done()).toEqual([]);
		expect(remote.state.connectedTo.every((url) => url === CDP)).toBe(true);
		expect(remote.state.disconnected).toBe(remote.state.connectedTo.length);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: [tab]});
	});

	test('another opens another tab of the same browser', async () => {
		await routes.handleOpenTabRoute(request());
		const second = (await routes.handleOpenTabRoute(request())).unwrap();

		expect(backend?.running()).toEqual(['browser-1']);
		expect(second).toMatchObject({id: 'tab-2', controller: 'person'});
		expect(tabs().map((tab) => tab.targetId)).toEqual(['T1-0', 'T1-1']);
		expect(done()).toEqual(['open T1-1']);
	});

	test('a new browser has what was kept restored into it, the cookies and each origin’s storage from a page that loads nothing', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		await routes.handleOpenTabRoute(request());

		expect(done()).toEqual(['cookies session', 'open T1-1', 'T1-1 route **/*', 'T1-1 goto https://shop.example.com', 'T1-1 set device=d-1', 'T1-1 close']);
		expect(tabs().map((tab) => tab.targetId)).toEqual(['T1-0']);
	});

	test('a profile whose sign-ins can’t be read any more opens empty', async () => {
		profileRow.credential = 'enc:not json';
		expect((await routes.handleOpenTabRoute(request())).isOk()).toBe(true);
		expect(done()).toEqual([]);
	});

	test('opens another browser where the service closed the one open', async () => {
		await routes.handleOpenTabRoute(request());
		await backend?.destroy('browser-1');
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: []});

		expect((await routes.handleOpenTabRoute(request())).isOk()).toBe(true);
		expect(rows.session('profile-1')?.backendRef).toBe('browser-2');
	});

	test('a browser that can’t be reached is closed, and the tab reported out of reach', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		remote.state.reachable = false;
		expect((await routes.handleOpenTabRoute(request())).unwrapErr()).toMatchObject({kind: 'provider_unreachable'});
		expect(backend?.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
	});

	test('Done saves what the browser holds as the connection’s credential, encrypted, closes the tab, and the browser with no tabs left', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		profileRow.credentialRejectedAt = new Date('2026-11-10T00:00:00Z');
		const tab = (await routes.handleOpenTabRoute(request())).unwrap();
		remote.remoteAt(CDP).cookies = SAVED.cookies;
		const connection = (await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify(SAVED)}`});
		expect(connection).toMatchObject({id: 'profile-1', signInNeeded: false});
		expect(done()).toContain('close T1-0');
		expect(backend?.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: []});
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
		const tab = (await routes.handleOpenTabRoute(request())).unwrap();
		const browser = remote.remoteAt(CDP);
		browser.cookies = [...SAVED.cookies, chips];
		browser.tabs = [
			{targetId: 'T1-0', url: 'https://shop.example.com/account', title: '', openerId: null, storage: [{name: 'device', value: 'd-1'}]},
			{targetId: 'X-1', url: 'about:blank', title: '', openerId: null, storage: []},
			{targetId: 'X-2', url: 'https://shop.example.com/cart', title: '', openerId: null, storage: [{name: 'device', value: 'd-1'}]},
			{targetId: 'X-3', url: 'https://login.example.org/sso', title: '', openerId: null, storage: null},
		];
		(await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrap();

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
		const tab = (await routes.handleOpenTabRoute(request())).unwrap();
		const browser = remote.remoteAt(CDP);
		browser.cookies = SAVED.cookies;
		browser.tabs[0]!.url = 'https://shop.example.com/';
		(await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'profile-1',
			credential: `enc:${JSON.stringify({cookies: SAVED.cookies, origins: [{origin: 'https://shop.example.com', localStorage: []}]})}`,
		});
	});

	test('Done closes the popups the tab opened with it, as a sign-in’s, and leaves the tabs tasks browse in, and their browser', async () => {
		await tasksTab('https://shop.example.com/cart');
		const tab = (await routes.handleOpenTabRoute(request())).unwrap();
		const popup = remote.popUp(CDP, 'T1-1', 'https://accounts.example.org/oauth');
		(await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrap();

		expect(done()).toEqual(expect.arrayContaining(['close T1-1', `close ${popup.targetId}`]));
		expect(remote.remoteAt(CDP).tabs.map((each) => each.targetId)).toEqual(['T1-0']);
		expect(backend?.running()).toEqual(['browser-1']);
		expect(tabs()).toEqual([expect.objectContaining({targetId: 'T1-0', heldByTaskId: 'task-1'})]);
	});

	test('Done with no browser open, or with its tab or browser closed meanwhile, saves nothing', async () => {
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', 'tab-1'))).unwrapErr()).toMatchObject({kind: 'conflict'});

		const tab = (await routes.handleOpenTabRoute(request())).unwrap();
		await routes.handleOpenTabRoute(request());
		remote.remoteAt(CDP).tabs = remote.remoteAt(CDP).tabs.filter((each) => each.targetId !== 'T1-0');
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('Open another')});

		await backend?.destroy('browser-1');
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', 'tab-2'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('Open a tab again')});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(rows.sessions.size).toBe(0);
	});

	test('closing a tab of the person’s saves what the browser holds, as every close does; one closed already is closed', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		const tab = (await routes.handleOpenTabRoute(request())).unwrap();
		remote.remoteAt(CDP).cookies = SAVED.cookies;
		(await routes.handleCloseTabRoute(request({}, 'profile-1', tab.id))).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify(SAVED)}`});
		expect(backend?.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
		expect((await routes.handleCloseTabRoute(request({}, 'profile-1', tab.id))).isOk()).toBe(true);
	});

	test('a tab a task browses in is shown as in use, its task named, and is not the person’s to finish or close', async () => {
		const agents = await tasksTab('https://shop.example.com/cart');
		const own = (await routes.handleOpenTabRoute(request())).unwrap();

		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			tabs: [{id: agents.id, controller: 'agent', task: 'Order the blue socks', reason: null, openedBy: null, url: 'https://shop.example.com/cart', title: 'Your cart'}, own],
		});
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', agents.id))).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect((await routes.handleCloseTabRoute(request({}, 'profile-1', agents.id))).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(tabs()).toHaveLength(2);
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

describe('a profile shared with other members', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	// The profile Dana's, shared with Alex by name or with every member; the viewer Alex.
	function sharedByDana(withEveryone = false) {
		profileRow.ownerUserId = 'user-2';
		profileRow.sharedWithEveryone = withEveryone;
		profileRow.shares = withEveryone ? [] : [{userId: 'user-1'}];
	}

	// The viewer, by their id.
	const as = (userId: string) => void (viewer.userId = userId);

	test('everyone it is shared with opens a tab of their own, sees its tabs, and finishes and closes their own, as its owner does', async () => {
		sharedByDana();
		const own = (await routes.handleOpenTabRoute(request())).unwrap();
		expect(own).toMatchObject({controller: 'person', openedBy: {userId: 'user-1', name: 'Alex'}});
		expect(tabs()).toEqual([expect.objectContaining({openedByUserId: 'user-1', heldByTaskId: null})]);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({tabs: [own]});

		const another = (await routes.handleOpenTabRoute(request())).unwrap();
		(await routes.handleCloseTabRoute(request({}, 'profile-1', another.id))).unwrap();
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', own.id))).unwrap()).toMatchObject({id: 'profile-1', ownerUserId: 'user-2'});
		expect(updateConnectionCredential).toHaveBeenCalledTimes(2);
		expect(backend?.running()).toEqual([]);

		sharedByDana(true);
		expect((await routes.handleOpenTabRoute(request())).isOk()).toBe(true);
	});

	test('a member’s own tab is theirs alone: the others see it in use by them, not where it is, and can’t take, finish or close it', async () => {
		sharedByDana(true);
		as('user-2');
		const danas = (await routes.handleOpenTabRoute(request())).unwrap();
		remote.remoteAt(CDP).tabs[0]!.url = 'https://accounts.example.org/sign-in';
		remote.remoteAt(CDP).tabs[0]!.title = 'Sign in';

		as('user-1');
		const alexs = (await routes.handleOpenTabRoute(request())).unwrap();
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			tabs: [{id: danas.id, controller: 'person', task: null, reason: null, openedBy: {userId: 'user-2', name: 'Dana'}, url: '', title: ''}, alexs],
		});
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', danas.id))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('another member’s own')});
		expect((await routes.handleCloseTabRoute(request({}, 'profile-1', danas.id))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('another member’s own')});
		expect((await sessions.reachPersonsTab('profile-1', danas.id, 'user-1')).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('another member’s own')});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(tabs()).toHaveLength(2);

		as('user-2');
		expect((await routes.handleGetBrowserRoute(request())).unwrap().tabs[0]).toMatchObject({url: 'https://accounts.example.org/sign-in', title: 'Sign in'});
		expect((await sessions.reachPersonsTab('profile-1', danas.id, 'user-2')).isOk()).toBe(true);
		expect((await sessions.reachPersonsTab('profile-1', alexs.id, 'user-2')).isErr()).toBe(true);
		(await routes.handleCloseTabRoute(request({}, 'profile-1', danas.id))).unwrap();
		expect(tabs().map((tab) => tab.id)).toEqual([alexs.id]);
	});

	test('a tab an agent handed over is everyone’s it is shared with: any of them watches it, and one gives it back', async () => {
		sharedByDana();
		const tab = await tasksTab('https://shop.example.com/cart', REASON);
		expect((await sessions.reachPersonsTab('profile-1', tab.id, 'user-1')).isOk()).toBe(true);
		expect((await sessions.reachPersonsTab('profile-1', tab.id, 'user-2')).isOk()).toBe(true);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			tabs: [{id: tab.id, controller: 'person', task: 'Order the blue socks', reason: REASON, openedBy: null, url: 'https://shop.example.com/cart', title: 'Your cart'}],
		});

		(await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrap();
		expect(rows.tabs.get(tab.id)).toMatchObject({controller: 'agent', heldByTaskId: 'task-1'});
		as('user-2');
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrapErr()).toMatchObject({kind: 'conflict', message: 'The agent has the tab again.'});
	});

	test('a member it is not shared with is told it is not found, nor is anything opened', async () => {
		profileRow.ownerUserId = 'user-2';
		usesProfile = false;
		expect((await routes.handleOpenTabRoute(request())).unwrapErr()).toMatchObject({kind: 'not_found'});
		expect((await routes.handleGetBrowserRoute(request())).unwrapErr()).toMatchObject({kind: 'not_found'});
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', 'tab-1'))).unwrapErr()).toMatchObject({kind: 'not_found'});
		expect((await routes.handleCloseTabRoute(request({}, 'profile-1', 'tab-1'))).unwrapErr()).toMatchObject({kind: 'not_found'});
		expect(backend?.running()).toEqual([]);
	});
});

describe('closing what was left open', () => {
	test('deleting the connection closes its browser, every tab of it', async () => {
		await tasksTab('https://shop.example.com/cart');
		await routes.handleOpenTabRoute(request());
		(await BROWSER_INTEGRATION.revoke!.run({id: 'profile-1', integrationId: 'browser', account: 'Workspace', credential: null}, ['profile-1'])).unwrap();

		expect(backend?.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
		expect(rows.tabs.size).toBe(0);
	});

	test('the sweeper closes a tab the person left for half an hour, saving what the browser holds, and leaves a newer one', async () => {
		profileRow.credential = `enc:${JSON.stringify(SAVED)}`;
		await routes.handleOpenTabRoute(request());
		remote.remoteAt(CDP).cookies = SAVED.cookies;
		await sweepIdleBrowsers(new Date(Date.now() + 29 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 31 * 60_000));
		expect(backend?.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify(SAVED)}`});
	});
});

describe('a tab an agent handed to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	test('is shown with the task that handed it over, by its title, and why', async () => {
		const tab = await tasksTab('https://shop.example.com/cart', REASON);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toEqual({
			tabs: [{id: tab.id, controller: 'person', task: 'Order the blue socks', reason: REASON, openedBy: null, url: 'https://shop.example.com/cart', title: 'Your cart'}],
		});
	});

	test('Done saves what the browser holds and gives the tab back to the agent, open as the person left it', async () => {
		const tab = await tasksTab('https://shop.example.com/cart', REASON);
		const renewed = [{...SAVED.cookies[0]!, value: 'renewed'}];
		remote.remoteAt(CDP).cookies = renewed;
		const connection = (await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledWith({connectionId: 'profile-1', credential: `enc:${JSON.stringify({cookies: renewed, origins: SAVED.origins})}`});
		expect(connection).toMatchObject({id: 'profile-1', signInNeeded: false});
		expect(rows.tabs.get(tab.id)).toMatchObject({controller: 'agent', reason: null, heldByTaskId: 'task-1'});
		expect(rows.tabs.get(tab.id)!.lastUsedAt > tab.lastUsedAt).toBe(true);
		expect(backend?.running()).toEqual(['browser-1']);
		expect(done()).toEqual([]);
		expect((await routes.handleGetBrowserRoute(request())).unwrap()).toMatchObject({tabs: [{controller: 'agent', reason: null}]});
	});

	test('Done once the tab or the browser was closed saves nothing, and says the agent opens another', async () => {
		const tab = await tasksTab('https://shop.example.com/cart', REASON);
		remote.remoteAt(CDP).tabs = [];
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', tab.id))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('the agent opens another')});

		rows.clear();
		const again = await tasksTab('https://shop.example.com/cart', REASON);
		await backend?.destroy('browser-2');
		expect((await routes.handleFinishTabRoute(request({}, 'profile-1', again.id))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('opens another when it goes on')});
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(rows.sessions.size).toBe(0);
	});

	test('closing it saves what the browser holds, as the agent’s own close does, and closes it', async () => {
		const tab = await tasksTab('https://shop.example.com/cart', REASON);
		(await routes.handleCloseTabRoute(request({}, 'profile-1', tab.id))).unwrap();

		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend?.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
	});

	test('the sweeper leaves it for half an hour, then saves what the browser holds and closes it', async () => {
		await tasksTab('https://shop.example.com/cart', REASON);
		await sweepIdleBrowsers(new Date(Date.now() + 28 * 60_000));
		expect(backend?.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 30 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend?.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
	});
});

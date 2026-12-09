import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';

import {afterAll, beforeAll, beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';
import WebSocket from 'ws';

import {ApiErr, type ApiError} from '@proxy/utils';
import type {BrowserTabRow} from '@proxy/db/browser-session';

/**
 * The live view's socket on a server of its own: whose upgrade is taken, and what one taken is
 * told, with who is signed in, their connections and their browser's tabs stood in for, and the
 * view itself recorded rather than run.
 */

const APP = 'https://app.example.com';

mock.module('../../server/middleware/allowed-origin', () => ({getAllowedOrigin: () => APP}));

// Alex, and Dana, whom Alex's profile is shared with, by their session cookies.
const signedIn = {cookie: 'session=alex'};
const dana = {cookie: 'session=dana'};
const USERS: Record<string, string> = {[signedIn.cookie]: 'user-1', [dana.cookie]: 'user-2'};
mock.module('../../utils/auth', () => ({
	authenticateApiRequest: async (headers: {cookie?: string}) => {
		const userId = USERS[headers.cookie ?? ''];
		return userId === undefined ? Err(ApiErr.unauthenticated()) : Ok({userId});
	},
}));

const viewer = {orgId: 'org-1', userId: 'user-1', slug: 'acme', name: 'Acme', role: 'member', onboarded: true, experiments: ['browser']};
mock.module('../../utils/user-org', () => ({
	requireViewerOf: async (userId: string, slug: string) => (slug === 'acme' ? Ok({...viewer, userId}) : Err(ApiErr.notFound('organization', slug))),
}));

// Profile-1 is Alex's, shared with Dana while she is in `sharedWith`; profile-2 is another
// member's, shared with neither, so not found, as a connection one doesn't use is.
const sharedWith = new Set(['user-2']);
mock.module('./routes', () => ({
	NOT_OFFERED: 'Browser profiles are not offered here.',
	requireProfile: async ({userId}: typeof viewer, connectionId: string) =>
		connectionId === 'profile-1' && (userId === 'user-1' || sharedWith.has(userId)) ? Ok({id: 'profile-1'}) : Err(ApiErr.notFound('connection', connectionId)),
}));

const touchBrowserTab = mock(async (_tabId: string) => Ok(undefined));
mock.module('@proxy/db/browser-session', () => ({touchBrowserTab}));

let offered = true;
mock.module('./profiles', () => ({browserOffered: async () => offered}));

const tab = {id: 'tab-1', sessionId: 'session-1', targetId: 'T1', controller: 'person'} as BrowserTabRow;
let reached: Result<{tab: BrowserTabRow; cdpUrl: string}, ApiError> = Ok({tab, cdpUrl: 'wss://browsers.test/b1'});
const reachPersonsTab = mock(async (_connectionId: string, _tabId: string, _userId: string) => reached);
mock.module('./sessions', () => ({
	reachPersonsTab,
	noLongerPersons: async () => Ok(null),
}));

const runLiveView = mock(
	async (
		socket: WebSocket,
		_target: {cdpUrl: string; targetId: string; ended: () => Promise<Result<string | null, ApiError>>; used: () => Promise<Result<void, ApiError>>; describe: Record<string, string>},
	) => {
		socket.send(JSON.stringify({type: 'page', url: 'https://shop.example.com/'}));
	},
);
mock.module('./live-view', () => ({runLiveView}));

const {handleLiveViewUpgrade, closeLiveViews} = await import('./live-route');

let server: Server;
let port = 0;

beforeAll(async () => {
	server = createServer();
	server.on('upgrade', handleLiveViewUpgrade);
	await new Promise<void>((resolve) => server.listen(0, resolve));
	port = (server.address() as AddressInfo).port;
});

afterAll(() => {
	closeLiveViews();
	server.close();
});

beforeEach(() => {
	reached = Ok({tab, cdpUrl: 'wss://browsers.test/b1'});
	offered = true;
	runLiveView.mockClear();
	reachPersonsTab.mockClear();
	touchBrowserTab.mockClear();
	sharedWith.add('user-2');
});

type Opened = {kind: 'refused'; status: number} | {kind: 'message'; message: string};

// Opens the socket at `path`, as the web app would, and what came of it: refused with a status, or
// the first message.
function openView(path: string, headers: Record<string, string> = {origin: APP, ...signedIn}): Promise<Opened> {
	return new Promise((resolve) => {
		const socket = new WebSocket(`ws://localhost:${port}${path}`, {headers});
		socket.on('unexpected-response', (_request, response) => {
			resolve({kind: 'refused', status: response.statusCode ?? 0});
			socket.terminate();
		});
		// Ending a socket refused before it opened is reported as an error, which is what was expected.
		socket.on('error', () => undefined);
		socket.on('message', (data) => {
			resolve({kind: 'message', message: data.toString()});
			socket.close();
		});
	});
}

const LIVE = '/api/orgs/acme/connections/profile-1/browser/tabs/tab-1/live';

describe('the live view’s socket', () => {
	test('shows the tab asked for of the person’s own profile’s browser, as it is reached, their input noted as a use of the tab', async () => {
		expect(await openView(LIVE)).toEqual({kind: 'message', message: JSON.stringify({type: 'page', url: 'https://shop.example.com/'})});
		expect(reachPersonsTab).toHaveBeenCalledWith('profile-1', 'tab-1', 'user-1');
		expect(runLiveView).toHaveBeenCalledTimes(1);
		const target = runLiveView.mock.calls[0]?.[1];
		expect(target).toMatchObject({cdpUrl: 'wss://browsers.test/b1', targetId: 'T1', describe: {connectionId: 'profile-1', sessionId: 'session-1', tabId: 'tab-1'}});
		expect(touchBrowserTab).not.toHaveBeenCalled();
		await target?.used();
		expect(touchBrowserTab).toHaveBeenCalledWith('tab-1');
	});

	test('shows a member the profile is shared with the tab asked for, as theirs to reach', async () => {
		expect(await openView(LIVE, {origin: APP, ...dana})).toEqual({kind: 'message', message: JSON.stringify({type: 'page', url: 'https://shop.example.com/'})});
		expect(reachPersonsTab).toHaveBeenCalledWith('profile-1', 'tab-1', 'user-2');
	});

	test('ends once the profile is no longer shared with the member watching, saying so', async () => {
		await openView(LIVE, {origin: APP, ...dana});
		const target = runLiveView.mock.calls[0]?.[1];
		expect((await target!.ended()).unwrap()).toBeNull();

		sharedWith.delete('user-2');
		expect((await target!.ended()).unwrap()).toBe('This profile is no longer shared with you.');
	});

	test('says why where the tab is another member’s own', async () => {
		reached = Err(ApiErr.conflict('This tab is another member’s own: only they see and use it.'));
		expect(await openView(LIVE, {origin: APP, ...dana})).toEqual({kind: 'message', message: JSON.stringify({type: 'ended', message: 'This tab is another member’s own: only they see and use it.'})});
		expect(runLiveView).not.toHaveBeenCalled();
	});

	test('says why where the tab isn’t the person’s to see', async () => {
		reached = Err(ApiErr.conflict('The agent has the tab again.'));
		expect(await openView(LIVE)).toEqual({kind: 'message', message: JSON.stringify({type: 'ended', message: 'The agent has the tab again.'})});
		expect(runLiveView).not.toHaveBeenCalled();
	});

	test('is refused to a page of another origin, which could open it with the person’s cookie', async () => {
		expect(await openView(LIVE, {origin: 'https://elsewhere.example.com', ...signedIn})).toEqual({kind: 'refused', status: 403});
		expect(await openView(LIVE, signedIn)).toEqual({kind: 'refused', status: 403});
	});

	test('is refused to someone not signed in, outside the organization, or whom the profile is not shared with', async () => {
		expect(await openView(LIVE, {origin: APP})).toEqual({kind: 'refused', status: 401});
		expect(await openView('/api/orgs/other/connections/profile-1/browser/tabs/tab-1/live')).toEqual({kind: 'refused', status: 404});
		expect(await openView('/api/orgs/acme/connections/profile-2/browser/tabs/tab-1/live')).toEqual({kind: 'refused', status: 404});
		expect(runLiveView).not.toHaveBeenCalled();
	});

	test('is refused where browser profiles are not offered', async () => {
		offered = false;
		expect(await openView(LIVE)).toEqual({kind: 'refused', status: 503});
		expect(runLiveView).not.toHaveBeenCalled();
	});

	test('is the only socket: any other address is refused', async () => {
		expect(await openView('/api/orgs/acme/connections/profile-1/browser')).toEqual({kind: 'refused', status: 404});
		expect(await openView('/api/orgs/acme/connections/profile-1/browser/live')).toEqual({kind: 'refused', status: 404});
		expect(await openView('/api/orgs/acme/connections/profile-1/browser/tabs/tab-1/live/more')).toEqual({kind: 'refused', status: 404});
	});
});

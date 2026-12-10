import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';

import {afterAll, beforeAll, beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';
import WebSocket from 'ws';

import {ApiErr, type ApiError} from '@proxy/utils';
import type {BrowserSessionRow} from '@proxy/db/browser-session';

import type {LiveViewTarget, Shown} from './live-view';

/**
 * The live view's socket on a server of its own: whose upgrade is taken, and what one taken is
 * told, with who is signed in, their connections and their profile's browsers stood in for, and the
 * view itself recorded rather than run.
 */

const APP = 'https://app.example.com';

mock.module('../../server/middleware/allowed-origin', () => ({getAllowedOrigin: () => APP}));

// Alex, and Dana, another member, by their session cookies.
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

// Profile-1 is Alex's own, so not found to Dana, as every member's own profile is to anyone else;
// profile-2 is another member's.
mock.module('./routes', () => ({
	NOT_OFFERED: 'Browser profiles are not offered here.',
	requireProfile: async ({userId}: typeof viewer, connectionId: string) =>
		connectionId === 'profile-1' && userId === 'user-1' ? Ok({id: 'profile-1'}) : Err(ApiErr.notFound('connection', connectionId)),
}));

const touchBrowser = mock(async (_browserId: string, _at?: {url: string; title: string}) => Ok(undefined));
mock.module('@proxy/db/browser-session', () => ({touchBrowser}));

let offered = true;
mock.module('./profiles', () => ({browserOffered: async () => offered}));

const browser = {id: 'tab-1', targetId: 'T1', controller: 'person'} as BrowserSessionRow;
let reached: Result<{browser: BrowserSessionRow; cdpUrl: string}, ApiError> = Ok({browser, cdpUrl: 'wss://browsers.test/b1'});
const reachShownTab = mock(async (_connectionId: string, _browserId: string) => reached);
// Who drives the tab, or why its view ends, asked by the view as it runs.
let shownNow: Shown = {kind: 'driven', by: 'person'};
const shownTab = mock(async (_connectionId: string, _browserId: string) => Ok(shownNow));
mock.module('./sessions', () => ({reachShownTab, shownTab}));

const runLiveView = mock(async (socket: WebSocket, _target: LiveViewTarget) => {
	socket.send(JSON.stringify({type: 'page', url: 'https://shop.example.com/'}));
});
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
	reached = Ok({browser, cdpUrl: 'wss://browsers.test/b1'});
	offered = true;
	runLiveView.mockClear();
	reachShownTab.mockClear();
	touchBrowser.mockClear();
	shownNow = {kind: 'driven', by: 'person'};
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
	test('shows the browser asked for of the person’s own profile, as it is reached, their input noted as a use of it', async () => {
		expect(await openView(LIVE)).toEqual({kind: 'message', message: JSON.stringify({type: 'page', url: 'https://shop.example.com/'})});
		expect(reachShownTab).toHaveBeenCalledWith(expect.objectContaining({id: 'profile-1'}), 'tab-1');
		expect(runLiveView).toHaveBeenCalledTimes(1);
		const target = runLiveView.mock.calls[0]?.[1];
		expect(target).toMatchObject({cdpUrl: 'wss://browsers.test/b1', targetId: 'T1', by: 'person', describe: {connectionId: 'profile-1', browserId: 'tab-1'}});
		expect(touchBrowser).not.toHaveBeenCalled();
		await target?.used({url: 'https://shop.example.com/cart', title: 'Your cart'});
		expect(touchBrowser).toHaveBeenCalledWith('tab-1', {url: 'https://shop.example.com/cart', title: 'Your cart'});
		await target?.used(null);
		expect(touchBrowser).toHaveBeenLastCalledWith('tab-1', undefined);
	});

	test('shows a tab an agent drives, of the person’s own profile, to watch', async () => {
		reached = Ok({browser: {...browser, controller: 'agent'}, cdpUrl: 'wss://browsers.test/b1'});
		expect(await openView(LIVE)).toEqual({kind: 'message', message: JSON.stringify({type: 'page', url: 'https://shop.example.com/'})});
		expect(runLiveView.mock.calls[0]?.[1]).toMatchObject({targetId: 'T1', by: 'agent'});
	});

	test('asks who drives the tab as the view runs, and ends once it is closed, as it is with the profile once its member leaves, saying why', async () => {
		await openView(LIVE);
		const target = runLiveView.mock.calls[0]?.[1];
		expect((await target!.shown()).unwrap()).toEqual({kind: 'driven', by: 'person'});

		shownNow = {kind: 'driven', by: 'agent'};
		expect((await target!.shown()).unwrap()).toEqual({kind: 'driven', by: 'agent'});

		shownNow = {kind: 'ended', message: 'The tab was closed.'};
		expect((await target!.shown()).unwrap()).toEqual({kind: 'ended', message: 'The tab was closed.'});
		expect(shownTab).toHaveBeenCalledWith('profile-1', 'tab-1');
	});

	test('says why where the tab can’t be shown, as an agent’s asleep', async () => {
		const asleep = 'The agent’s tab is asleep at “Your orders”, its browser closed. It opens again as the agent goes on in it.';
		reached = Err(ApiErr.conflict(asleep));
		expect(await openView(LIVE)).toEqual({kind: 'message', message: JSON.stringify({type: 'ended', message: asleep})});
		expect(runLiveView).not.toHaveBeenCalled();
	});

	test('is refused to a page of another origin, which could open it with the person’s cookie', async () => {
		expect(await openView(LIVE, {origin: 'https://elsewhere.example.com', ...signedIn})).toEqual({kind: 'refused', status: 403});
		expect(await openView(LIVE, signedIn)).toEqual({kind: 'refused', status: 403});
	});

	test('is refused to someone not signed in, outside the organization, or whose profile it isn’t', async () => {
		expect(await openView(LIVE, {origin: APP})).toEqual({kind: 'refused', status: 401});
		expect(await openView(LIVE, {origin: APP, ...dana})).toEqual({kind: 'refused', status: 404});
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

	test('refuses an address that won’t decode, without anyone signed in, rather than failing the server', async () => {
		expect(await openView('/api/orgs/%ZZ/connections/profile-1/browser/tabs/tab-1/live', {})).toEqual({kind: 'refused', status: 404});
		expect(await openView('/api/orgs/acme/connections/profile-1/browser/tabs/%E0%A4%A/live', {})).toEqual({kind: 'refused', status: 404});
		expect(await openView(LIVE)).toMatchObject({kind: 'message'});
	});
});

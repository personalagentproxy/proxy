import {beforeEach, describe, expect, mock, test} from 'bun:test';
import type {Page} from 'playwright-core';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';
import type {BrowserSessionRow} from '@proxy/db/browser-session';

import type {BlobFile, BlobOwner} from '../../blobs/blobs';
import type {Step} from './act';
import {fakeBrowserRows, fakeRemoteBrowsers} from './fake-browser';
import type {Screenshot} from './screenshot';

/**
 * A browser profile's tools on the fake browser backend, with the database's rows kept in memory,
 * the browsers Playwright reaches stood in for by ones that keep their tabs and cookies
 * (fake-browser.ts), and the page itself (page.ts: going somewhere, reading it; act.ts: acting on
 * it) by one that records what it was asked, so the browsers are what is tested: which tab an
 * agent's tools work in, when its browser is started, put to sleep and opened again, who may use it,
 * and what is saved as it closes.
 */

// The tasks the tabs are opened for, by their titles, as a hand-over's refusal names them.
type Task = {id: string; parentId: string | null; title: string; lastActiveAt: Date; finishedAt: Date | null};
const tasks = new Map<string, Task>(
	[
		{id: 'task-1', title: 'Find the last order'},
		{id: 'task-2', title: 'Check the account'},
	].map((task) => [task.id, {parentId: null, lastActiveAt: new Date(), finishedAt: null, ...task}]),
);

const rows = fakeBrowserRows();
mock.module('@proxy/db/browser-session', () => rows.module);

mock.module('@proxy/db/task', () => ({getHoldingTask: async (_orgId: string, taskId: string) => Ok(tasks.get(taskId) ?? null)}));

// The built-in agent's threads, by the task each makes its calls for now: agent-1's task-3 is a
// sub-agent's, as a chat of Personal Agent Proxy's runs it; task-1 and task-2 are an MCP client's,
// with no thread. What each thread was woken with, by its id; one gone is woken with nothing.
const threads = new Map([['agent-1/task-3', 'sub-agent-3']]);
const gone = new Set<string>();
const woken: Array<{threadId: string; text: string}> = [];
mock.module('@proxy/db/harness', () => ({
	getTaskThread: async (agentId: string, taskId: string) => Ok(threads.get(`${agentId}/${taskId}`) ?? null),
	wakeThread: async (threadId: string, text: string) => {
		if (gone.has(threadId)) {
			return Ok(false);
		}
		woken.push({threadId, text});
		return Ok(true);
	},
}));

const SAVED = {
	cookies: [{name: 'session', value: 'abc', domain: '.shop.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const}],
	origins: [{origin: 'https://help.shop.example.com', localStorage: [{name: 'seen', value: 'h-1'}]}],
};

const profile = {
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
	defaults: [{actionId: 'read'}],
	credential: null,
	credentialRejectedAt: null as Date | null,
};

// Readable stand-ins for encryption, so a test can see what was stored.
mock.module('../../utils/secret-crypto', () => ({
	encryptSecret: (plaintext: string): Result<string, ApiError> => Ok(`enc:${plaintext}`),
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

let backend: FakeBrowserBackend = fakeBrowserBackend();

const mockEnv: {APP_URL?: string} = {};

mock.module('../../utils/env', () => ({env: mockEnv}));

mock.module('../../backends/backends', () => ({browserBackend: async () => backend, sandboxBackend: async () => null}));

const remote = fakeRemoteBrowsers();
mock.module('playwright-core', () => ({chromium: remote.chromium}));

// The page: going somewhere takes the tab there, an address as it was asked for, and reading it
// answers with where the tab is, so a test sees which tab a tool worked in.
const realPage = await import('./page');
const goTo = mock(async (page: Page, asked: string): Promise<Result<void, ApiError>> => {
	await page.goto(realPage.addressOf(asked, page.url()).unwrapOr(asked));
	return Ok(undefined);
});
const readPage = mock(async (page: Page, part: number): Promise<Result<string, ApiError>> => Ok(`Page: ${page.url()} (part ${part})`));

mock.module('./page', () => ({...realPage, goTo, readPage}));

// Acting on the page (act.ts): the step it was asked for, and the page after; a tab the step opened
// is followed with `keep`.
const act = mock(async (page: Page, _step: Step, _keep: (opened: Page) => Promise<Result<void, ApiError>>): Promise<Result<string, ApiError>> => Ok(`Page after, at ${page.url()}`));

mock.module('./act', () => ({act}));

// Picturing the page (screenshot.ts): the picture it answers with.
const screenshotPage = mock(async (_page: Page, _whole: boolean): Promise<Result<Screenshot, ApiError>> =>
	Ok({png: new Uint8Array([137, 80, 78, 71]), title: 'Your orders', url: 'https://shop.example.com/orders'}),
);

mock.module('./screenshot', () => ({screenshotPage}));

// The blobs made, with the bytes each was given.
const stored: Array<{owner: BlobOwner; file: BlobFile; bytes: number[]}> = [];

mock.module('../../blobs/blobs', () => ({
	ownerOf: (agent: {orgId: string; agentId: string}): BlobOwner => ({orgId: agent.orgId, agentId: agent.agentId}),
	storeBlob: async (owner: BlobOwner, file: BlobFile, body: ReadableStream<Uint8Array>) => {
		const bytes = [...new Uint8Array(await new Response(body).arrayBuffer())];
		stored.push({owner, file, bytes});
		return Ok({id: 'blob-1', name: file.name, type: file.type, size: bytes.length});
	},
	blobLines: (blob: {id: string; name: string | null; size: number}) => [`Blob: ${blob.id}`, `Name: ${blob.name}`, `Size: ${blob.size} B`],
}));

// The developer tools (devtools.ts): what each call was asked, on the page at which address, answered
// with a line saying so after saving a blob of the agent's through the store it was given.
const realDevtools = await import('./devtools');
type DevtoolsRequest = import('./devtools').DevtoolsRequest;
type Store = import('./devtools').Store;
const devtoolsAsked: Array<{url: string; request: Omit<DevtoolsRequest, 'method' | 'params'> & Partial<DevtoolsRequest>; script?: string}> = [];
const devtoolsOf = mock(async (page: Page) => Ok({send: async () => ({}), on: () => undefined, detach: async () => undefined, url: page.url()}));
const runCommand = mock(async (session: {url: string}, request: DevtoolsRequest, store: Store) => {
	devtoolsAsked.push({url: session.url, request});
	return (await store({name: 'logo.png', type: null}, new Blob([new Uint8Array([1, 2])]).stream())).map(() => `${request.method} answered.`);
});
const runScript = mock(async (session: {url: string}, script: string, request: Omit<DevtoolsRequest, 'method' | 'params'>, _store: Store) => {
	devtoolsAsked.push({url: session.url, request, script});
	return Ok('The script answered.');
});

const runDownload = mock(async (session: {url: string}, url: string, name: string | null, _store: Store) => {
	devtoolsAsked.push({url: session.url, request: {watch: null, save: null}, script: `download ${url} as ${name}`});
	return Ok(`Downloaded ${url}.`);
});

mock.module('./devtools', () => ({...realDevtools, devtoolsOf, runCommand, runDownload, runScript}));

const {
	runBrowserClick,
	runBrowserClose,
	runBrowserDevtools,
	runBrowserDownload,
	runBrowserEvaluate,
	runBrowserHandOver,
	runBrowserOpen,
	runBrowserRead,
	runBrowserScreenshot,
	runBrowserSelect,
	runBrowserType,
} = await import('./tools');
const {sweepIdleBrowsers} = await import('./sweeper');
const {closeAgentsBrowsers, finishPersonsTab, openTabForPerson, takeAgentsTab} = await import('./sessions');

const signedIn = {agentId: 'agent-1', orgId: 'org-1', ownerUserId: 'user-1', providerId: 'claude', name: 'Claude', orgSlug: 'acme', experiments: []};

// Where the browser the backend made `n`th is reached.
const cdp = (n: number) => `wss://browsers.test/browser-${n}`;

// A call of agent-1's for task-1, unless another agent or task is given.
function run(params: Record<string, unknown> = {}, {agentId = 'agent-1', taskId = 'task-1'} = {}) {
	return {caller: {agent: {...signedIn, agentId}, via: 'mcp' as const, taskId}, connection: {...profile}, params};
}

// The tab's id an answer is under.
function tabOf(answer: string): string {
	return /^Tab: (\S+)/.exec(answer)?.[1] ?? '';
}

// A new tab of the agent's at the page, by its id.
async function newTab(url = 'https://shop.example.com/', by?: {agentId?: string; taskId?: string}): Promise<string> {
	return tabOf((await runBrowserOpen(run({url}, by))).unwrap());
}

// The profile's tabs, as their rows have them.
function browsers() {
	return rows.ofProfile('profile-1').map(({agentId, taskId, controller, state, backendRef, targetId}) => ({agentId, taskId, controller, state, backendRef, targetId}));
}

// The ids of the tabs open in the browser made `n`th.
function open(n = 1) {
	return remote.remoteAt(cdp(n)).tabs.map((tab) => tab.targetId);
}

function setBrowser(tabId: string, change: Partial<BrowserSessionRow>) {
	rows.browsers.set(tabId, {...rows.browsers.get(tabId)!, ...change});
}

// 5 minutes and a moment after now: what the sweeper takes as left.
const later = (minutes = 6) => new Date(Date.now() + minutes * 60_000);

// What was last saved of the profile's sign-ins.
function lastSaved() {
	return JSON.parse((rows.saved.at(-1) ?? 'null').replace(/^enc:/, ''));
}

// The cookies restored, one entry for each browser started with some.
const restored = () => remote.state.done.filter((done) => done.startsWith('cookies'));

beforeEach(() => {
	mock.clearAllMocks();
	rows.clear();
	remote.clear();
	backend = fakeBrowserBackend();
	rows.credentials.set('profile-1', `enc:${JSON.stringify(SAVED)}`);
	stored.length = 0;
	devtoolsAsked.length = 0;
	woken.length = 0;
	gone.clear();
	delete mockEnv.APP_URL;
});

describe('opening a page', () => {
	test('opens a new tab of the agent’s, for its task, in a browser of its own with the sign-ins restored, and answers with the page under its id', async () => {
		const answer = (await runBrowserOpen(run({url: 'https://shop.example.com/account'}))).unwrap();
		const tab = tabOf(answer);

		expect(answer).toBe(`Tab: ${tab}\nPage: https://shop.example.com/account (part 1)`);
		expect(backend.running()).toEqual(['browser-1']);
		expect(browsers()).toEqual([{agentId: 'agent-1', taskId: 'task-1', controller: 'agent', state: 'running', backendRef: 'browser-1', targetId: 'T1-0'}]);
		expect(rows.browsers.get(tab)).toMatchObject({url: 'https://shop.example.com/account'});
		expect(restored()).toEqual(['cookies session']);
		expect(open()).toEqual(['T1-0']);
		// One connection restoring the sign-ins, one browsing in the tab.
		expect(remote.state.connectedTo).toHaveLength(2);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://shop.example.com/account']);
		expect(readPage.mock.calls.map(([, part]) => part)).toEqual([1]);
	});

	test('a new tab notes the thread whose call opened it, a sub-agent’s, for its chat to show it; one an MCP client opens, none', async () => {
		const bySubAgent = await newTab('https://shop.example.com/', {taskId: 'task-3'});
		const byClient = await newTab('https://shop.example.com/');
		const own = (await openTabForPerson({...profile})).unwrap().id;

		expect(rows.browsers.get(bySubAgent)?.threadId).toBe('sub-agent-3');
		expect(rows.browsers.get(byClient)?.threadId).toBeNull();
		expect(rows.browsers.get(own)?.threadId).toBeNull();
		// Its task made anew later, the tab still notes the thread.
		threads.set('agent-1/task-4', 'sub-agent-3');
		(await runBrowserRead(run({tab: bySubAgent}, {taskId: 'task-4'}))).unwrap();
		expect(rows.browsers.get(bySubAgent)).toMatchObject({taskId: 'task-3', threadId: 'sub-agent-3'});
		threads.delete('agent-1/task-4');
	});

	test('a new tab’s answer says once where the person can watch it, where the server has an address of its own', async () => {
		mockEnv.APP_URL = 'https://app.example.com';
		const answer = (await runBrowserOpen(run({url: 'https://shop.example.com/account'}))).unwrap();
		const tab = tabOf(answer);

		expect(answer).toBe(
			`Tab: ${tab}\nThe person can watch this tab at https://app.example.com/acme/connections/profile-1?tab=browser&live=${tab}, and take it over there: send them the link where they should see what you do.\nPage: https://shop.example.com/account (part 1)`,
		);
		expect((await runBrowserOpen(run({tab, url: '/orders'}))).unwrap()).toBe(`Tab: ${tab}\nPage: https://shop.example.com/orders (part 1)`);
		expect((await runBrowserRead(run({tab}))).unwrap()).not.toContain('can watch');
	});

	test('starts a profile never used empty, signed in nowhere', async () => {
		rows.credentials.set('profile-1', null);
		expect((await runBrowserOpen(run({url: 'example.org'}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-1']);
		expect(restored()).toEqual([]);
	});

	test('without tab, needs a whole address, a new tab being at no page; with it, goes on in the tab, or answers with its page again', async () => {
		for (const params of [{}, {url: '/orders'}]) {
			expect((await runBrowserOpen(run(params))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_open without tab opens a new tab')});
		}
		expect(backend.running()).toEqual([]);

		const tab = await newTab('https://shop.example.com/account');
		expect((await runBrowserOpen(run({tab}))).unwrap()).toBe(`Tab: ${tab}\nPage: https://shop.example.com/account (part 1)`);
		expect((await runBrowserOpen(run({tab, url: '/orders'}))).unwrap()).toBe(`Tab: ${tab}\nPage: https://shop.example.com/orders (part 1)`);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('each new tab is in a browser of its own, with the sign-ins as last saved, and each is gone on in by its id', async () => {
		const shop = await newTab('https://shop.example.com/orders');
		const bank = await newTab('https://bank.example.org/', {taskId: 'task-2'});

		expect(backend.running()).toEqual(['browser-1', 'browser-2']);
		expect(browsers()).toEqual([
			{agentId: 'agent-1', taskId: 'task-1', controller: 'agent', state: 'running', backendRef: 'browser-1', targetId: 'T1-0'},
			{agentId: 'agent-1', taskId: 'task-2', controller: 'agent', state: 'running', backendRef: 'browser-2', targetId: 'T2-0'},
		]);
		expect((await runBrowserRead(run({tab: shop}))).unwrap()).toEndWith('Page: https://shop.example.com/orders (part 1)');
		// A tab is the agent's whatever task calls with it.
		expect((await runBrowserRead(run({tab: bank}, {taskId: 'task-1'}))).unwrap()).toEndWith('Page: https://bank.example.org/ (part 1)');
		expect(restored()).toEqual(['cookies session', 'cookies session']);
	});

	test('another agent’s tab, or an id none answered with, is no tab of the caller’s, and nothing is done in it', async () => {
		const tab = await newTab();
		for (const answer of [
			await runBrowserRead(run({tab}, {agentId: 'agent-2'})),
			await runBrowserOpen(run({tab, url: '/cart'}, {agentId: 'agent-2'})),
			await runBrowserRead(run({tab: 'not-a-tab'})),
		]) {
			expect(answer.unwrapErr()).toMatchObject({
				kind: 'conflict',
				message: expect.stringContaining('of yours in this profile’s browser: it was closed, by you or the person, or the id isn’t one browser_open answered with.'),
			});
		}
		expect((await runBrowserClose(run({tab}, {agentId: 'agent-2'}))).unwrap()).toContain('nothing was closed');
		expect(backend.running()).toEqual(['browser-1']);
		expect(goTo).toHaveBeenCalledTimes(1);
	});

	test('a tab the site closed, the browser left with none, opens again at the page it was at, and says so', async () => {
		const tab = await newTab('https://shop.example.com/orders');
		remote.remoteAt(cdp(1)).tabs = [];

		const answer = (await runBrowserRead(run({tab}))).unwrap();
		expect(answer).toBe(
			`Tab: ${tab}\nTab ${tab} had no browser any more, as one left unused for 5 minutes is put to sleep, so it was opened again just now at the page it was at, signed in: what was typed into it and its history are gone.\nPage: https://shop.example.com/orders (part 1)`,
		);
		expect(backend.running()).toEqual(['browser-1']);
		expect(browsers()).toEqual([expect.objectContaining({targetId: 'T1-2'})]);
	});

	test('opens any site’s page, and refuses what is no web page’s address before a browser is started for it', async () => {
		expect((await runBrowserOpen(run({url: 'javascript:alert(1)'}))).unwrapErr()).toMatchObject({
			kind: 'validation_error',
			message: expect.stringContaining('is not the address of a web page'),
		});
		expect(backend.running()).toEqual([]);

		expect((await runBrowserOpen(run({url: 'https://other.example.org/a'}))).isOk()).toBe(true);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://other.example.org/a']);
	});

	test('a tab whose browser the service ended, as at the end of its lifetime, opens again in a new one at its page, the last save restored', async () => {
		const tab = await newTab('https://shop.example.com/orders');
		await backend.destroy('browser-1');

		expect((await runBrowserRead(run({tab}))).unwrap()).toContain('was opened again just now at the page it was at');
		expect(backend.running()).toEqual(['browser-2']);
		expect(restored()).toEqual(['cookies session', 'cookies session']);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://shop.example.com/orders', 'https://shop.example.com/orders']);
		expect(browsers()).toEqual([expect.objectContaining({state: 'running', backendRef: 'browser-2', targetId: 'T2-0'})]);
	});

	test('a page that won’t open in a new tab is the agent’s to read, and the tab is closed again, its id never given', async () => {
		goTo.mockResolvedValueOnce(realPage.addressOf('/orders', 'about:blank').map(() => undefined));
		expect((await runBrowserOpen(run({url: 'https://shop.example.com/'}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
		expect(readPage).not.toHaveBeenCalled();
		expect(backend.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});
});

describe('reading the page again', () => {
	test('reads the part asked for of the page the tab is at', async () => {
		const tab = await newTab();
		expect((await runBrowserRead(run({tab, part: 2}))).unwrap()).toBe(`Tab: ${tab}\nPage: https://shop.example.com/ (part 2)`);
		expect((await runBrowserRead(run({tab, part: 0}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
	});

	test('needs the tab’s id', async () => {
		expect((await runBrowserRead(run())).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_read takes tab')});
		expect(backend.running()).toEqual([]);
	});
});

describe('taking a screenshot', () => {
	test('makes a blob of the agent’s of a picture of the page the tab is at, named for its host and when', async () => {
		const tab = await newTab();
		const answer = (await runBrowserScreenshot(run({tab}))).unwrap();

		expect(answer.split('\n')).toEqual([
			'Took a screenshot of the page as the tab’s window shows it: “Your orders”, https://shop.example.com/orders.',
			'Blob: blob-1',
			expect.stringMatching(/^Name: shop\.example\.com \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.png$/),
			'Size: 4 B',
		]);
		expect(stored).toEqual([{owner: {orgId: 'org-1', agentId: 'agent-1'}, file: {name: expect.stringMatching(/\.png$/), type: 'image/png'}, bytes: [137, 80, 78, 71]}]);
		expect(screenshotPage.mock.calls.map(([page, whole]) => [page.url(), whole])).toEqual([['https://shop.example.com/', false]]);
	});

	test('takes the whole page with whole', async () => {
		const tab = await newTab();
		expect((await runBrowserScreenshot(run({tab, whole: true}))).unwrap()).toStartWith('Took a screenshot of the whole page:');
		expect(screenshotPage.mock.calls.map(([, whole]) => whole)).toEqual([true]);
		expect((await runBrowserScreenshot(run({tab, whole: 'yes'}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
	});

	test('of another site’s page, is named for that site, and of a page with no host, a screenshot', async () => {
		const tab = await newTab();
		screenshotPage.mockResolvedValueOnce(Ok({png: new Uint8Array([1]), title: 'Sign in', url: 'https://accounts.example.org/signin'}));
		expect((await runBrowserScreenshot(run({tab}))).unwrap()).toMatch(/^Name: accounts\.example\.org .*\.png$/m);

		screenshotPage.mockResolvedValueOnce(Ok({png: new Uint8Array([1]), title: '', url: 'about:blank'}));
		expect((await runBrowserScreenshot(run({tab}))).unwrap()).toMatch(/^Name: Screenshot .*\.png$/m);
	});

	test('of an asleep tab, opens it again first, and says so', async () => {
		const tab = await newTab();
		await sweepIdleBrowsers(later());
		const answer = (await runBrowserScreenshot(run({tab}))).unwrap();
		expect(answer).toStartWith(`Tab ${tab} had no browser any more`);
		expect(answer).toContain('Took a screenshot of the page');
	});

	test('of no tab of the agent’s, pictures nothing', async () => {
		expect((await runBrowserScreenshot(run({tab: 'not-a-tab'}))).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect(backend.running()).toEqual([]);
		expect(screenshotPage).not.toHaveBeenCalled();
		expect(stored).toEqual([]);
	});
});

describe('the developer tools', () => {
	test('send a command to the page the tab is at, answering under the tab’s id, saving blobs as the agent’s', async () => {
		const tab = await newTab('https://shop.example.com/orders');
		const answer = (await runBrowserDevtools(run({tab, method: 'Page.getResourceContent', params: {frameId: 'F', url: '/logo.png'}, save: {field: 'content', name: 'logo.png'}}))).unwrap();

		expect(answer).toBe(`Tab: ${tab}\nPage.getResourceContent answered.`);
		expect(devtoolsAsked).toEqual([
			{url: 'https://shop.example.com/orders', request: {method: 'Page.getResourceContent', params: {frameId: 'F', url: '/logo.png'}, watch: null, save: {field: 'content', name: 'logo.png'}}},
		]);
		expect(stored).toEqual([{owner: {orgId: 'org-1', agentId: 'agent-1'}, file: {name: 'logo.png', type: null}, bytes: [1, 2]}]);
	});

	test('watch the network and the console for 3 seconds where not told what or how long, and with only a watch send nothing', async () => {
		const tab = await newTab();
		(await runBrowserDevtools(run({tab, watch: {}}))).unwrap();
		(await runBrowserDevtools(run({tab, method: 'Page.reload', watch: {events: ['Page.frameNavigated'], ms: 500, bodies: '/api/'}}))).unwrap();

		expect(devtoolsAsked.map(({request}) => [request.method, request.watch])).toEqual([
			[null, {events: realDevtools.DEFAULT_EVENTS, ms: 3_000, bodies: null}],
			['Page.reload', {events: ['Page.frameNavigated'], ms: 500, bodies: '/api/'}],
		]);
	});

	test('refuse a call with nothing to do, a name that is no command’s or event’s, a watch too long, and a save with no field or no method', async () => {
		const tab = await newTab();
		const refused = async (params: Record<string, unknown>) => (await runBrowserDevtools(run({tab, ...params}))).unwrapErr();

		expect(await refused({})).toMatchObject({kind: 'validation_error', message: expect.stringContaining('a method to send, a watch to record events, or both')});
		expect(await refused({method: 'getCookies'})).toMatchObject({kind: 'validation_error', message: expect.stringContaining('Domain.name')});
		expect(await refused({watch: {events: ['network']}})).toMatchObject({kind: 'validation_error'});
		expect(await refused({watch: {ms: 60_000}})).toMatchObject({kind: 'validation_error'});
		expect(await refused({method: 'Page.captureScreenshot', save: {name: 'page.png'}})).toMatchObject({kind: 'validation_error', message: expect.stringContaining('save takes the field')});
		expect(await refused({watch: {}, save: {field: 'data'}})).toMatchObject({kind: 'validation_error', message: expect.stringContaining('save takes the field')});
		expect(devtoolsAsked).toEqual([]);
	});

	test('run a script in the page the tab is at, with what to watch and save', async () => {
		const tab = await newTab('https://shop.example.com/orders');
		const answer = (await runBrowserEvaluate(run({tab, script: 'document.title', watch: {ms: 0}, save: {name: 'title.txt'}}))).unwrap();

		expect(answer).toBe(`Tab: ${tab}\nThe script answered.`);
		expect(devtoolsAsked).toEqual([
			{url: 'https://shop.example.com/orders', script: 'document.title', request: {watch: {events: realDevtools.DEFAULT_EVENTS, ms: 0, bodies: null}, save: {field: '', name: 'title.txt'}}},
		]);
		expect((await runBrowserEvaluate(run({tab}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_evaluate takes tab and script')});
	});

	test('download a file by its whole address, or a path from the page the tab is at, refusing one that is no web page’s', async () => {
		const tab = await newTab('https://shop.example.com/orders');
		expect((await runBrowserDownload(run({tab, url: 'https://cdn.example.net/clip.mp4', name: 'clip.mp4'}))).unwrap()).toBe(`Tab: ${tab}\nDownloaded https://cdn.example.net/clip.mp4.`);
		(await runBrowserDownload(run({tab, url: '/images/logo.png'}))).unwrap();
		expect((await runBrowserDownload(run({tab, url: 'file:///etc/passwd'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('not the address of a web page')});
		expect((await runBrowserDownload(run({tab}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_download takes tab and url')});

		expect(devtoolsAsked.map(({script}) => script)).toEqual(['download https://cdn.example.net/clip.mp4 as clip.mp4', 'download https://shop.example.com/images/logo.png as null']);
	});

	test('are refused on another agent’s tab, and on one the person took, doing nothing', async () => {
		const tab = await newTab();
		expect((await runBrowserDevtools(run({tab, method: 'Network.getCookies'}, {agentId: 'agent-2'}))).unwrapErr()).toMatchObject({kind: 'conflict'});

		(await takeAgentsTab(profile, tab)).unwrap();
		expect((await runBrowserEvaluate(run({tab, script: 'document.cookie'}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('The person took over tab')});
		expect((await runBrowserDownload(run({tab, url: '/logo.png'}))).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect(devtoolsAsked).toEqual([]);
		expect(devtoolsOf).not.toHaveBeenCalled();
	});
});

describe('acting on the page', () => {
	test('clicks, types and chooses on the page the tab is at, by ref, answering with the page after', async () => {
		const shop = await newTab();
		const bank = await newTab('https://bank.example.org/');
		expect((await runBrowserClick(run({tab: shop, ref: 12}))).unwrap()).toBe(`Tab: ${shop}\nPage after, at https://shop.example.com/`);
		expect((await runBrowserType(run({tab: shop, ref: '14', text: 'blue socks', submit: true}))).isOk()).toBe(true);
		expect((await runBrowserType(run({tab: shop, ref: 14, text: ''}))).isOk()).toBe(true);
		expect((await runBrowserSelect(run({tab: bank, ref: 15, option: 'Large'}))).unwrap()).toBe(`Tab: ${bank}\nPage after, at https://bank.example.org/`);

		expect(act.mock.calls.map(([, step]) => step)).toEqual([
			{kind: 'click', ref: 12},
			{kind: 'type', ref: 14, text: 'blue socks', submit: true},
			{kind: 'type', ref: 14, text: '', submit: false},
			{kind: 'select', ref: 15, option: 'Large'},
		]);
	});

	test('a tab a click opened, as a sign-in’s popup, is gone on in, noted where it is, and once it closes itself, the tab before it', async () => {
		const tab = await newTab();
		act.mockImplementationOnce(async (page, _step, keep) => {
			const popup = remote.popUp(cdp(1), 'https://accounts.example.org/oauth');
			const opened = page
				.context()
				.pages()
				.find((each) => each.url() === popup.url)!;
			(await keep(opened)).unwrap();
			return Ok(`Page after, at ${opened.url()}`);
		});
		expect((await runBrowserClick(run({tab, ref: 12}))).unwrap()).toBe(`Tab: ${tab}\nPage after, at https://accounts.example.org/oauth`);
		expect(browsers()).toEqual([expect.objectContaining({targetId: 'T1-2'})]);
		expect(rows.browsers.get(tab)).toMatchObject({url: 'https://accounts.example.org/oauth'});
		expect((await runBrowserRead(run({tab}))).unwrap()).toEndWith('Page: https://accounts.example.org/oauth (part 1)');

		remote.remoteAt(cdp(1)).tabs = remote.remoteAt(cdp(1)).tabs.filter((each) => each.targetId !== 'T1-2');
		expect((await runBrowserRead(run({tab}))).unwrap()).toEndWith('Page: https://shop.example.com/ (part 1)');
		expect(browsers()).toEqual([expect.objectContaining({targetId: 'T1-0'})]);
	});

	test('in a tab just opened again, does nothing, its refs being of a page gone, and says to read it first', async () => {
		const tab = await newTab();
		await sweepIdleBrowsers(later());

		expect((await runBrowserClick(run({tab, ref: 12}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: expect.stringContaining('Its refs are new, so nothing was done: read it with browser_read, then act on the refs it answers with.'),
		});
		expect(act).not.toHaveBeenCalled();
		expect((await runBrowserClick(run({tab, ref: 12}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: `Tab ${tab} was opened again, or was the person’s, since you last read its page, so its refs may name other elements now and nothing was done: read it with browser_read, then act on the refs it answers with.`,
		});
		expect(act).not.toHaveBeenCalled();

		(await runBrowserRead(run({tab}))).unwrap();
		expect((await runBrowserClick(run({tab, ref: 12}))).isOk()).toBe(true);
		expect(act).toHaveBeenCalledTimes(1);
	});

	test('in a tab a screenshot opened again, or whose site closed its page, does nothing either until it is read', async () => {
		const tab = await newTab();
		await sweepIdleBrowsers(later());
		(await runBrowserScreenshot(run({tab}))).unwrap();
		expect((await runBrowserType(run({tab, ref: 14, text: 'blue socks'}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: expect.stringContaining('since you last read its page'),
		});

		(await runBrowserOpen(run({tab}))).unwrap();
		remote.remoteAt(cdp(2)).tabs = [];
		expect((await runBrowserScreenshot(run({tab}))).isOk()).toBe(true);
		expect((await runBrowserSelect(run({tab, ref: 15, option: 'Large'}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('since you last read its page')});
		expect(act).not.toHaveBeenCalled();
	});

	test('refuses what isn’t a ref, or typing without text, saying what each takes', async () => {
		const tab = await newTab();
		expect((await runBrowserClick(run({tab, ref: 'Place order'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_click takes tab and ref')});
		expect((await runBrowserType(run({tab, ref: 14}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_type takes tab, ref and text')});
		expect((await runBrowserSelect(run({tab, ref: 15}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_select takes tab, ref and option')});
		expect((await runBrowserClick(run({ref: 12}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
		expect(act).not.toHaveBeenCalled();
	});
});

describe('handing the tab to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	test('makes the tab the person’s, with why, still the agent’s, and answers with the link to send them', async () => {
		mockEnv.APP_URL = 'https://app.example.com';
		const tab = await newTab();
		const answer = (await runBrowserHandOver(run({tab, reason: `  ${REASON} `}))).unwrap();

		expect(answer).toContain(`Tab ${tab} is the person’s now, at the page it was at.`);
		expect(answer).toContain(`Send them this link, which opens the tab for them: https://app.example.com/acme/connections/profile-1?tab=browser&live=${tab}, where they see what you asked`);
		expect(answer).toContain('Nothing can be done in it until they give it back; left unused for 5 minutes it is put to sleep, still theirs');
		expect([...rows.browsers.values()]).toEqual([expect.objectContaining({controller: 'person', reason: REASON, agentId: 'agent-1', taskId: 'task-1'})]);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('without an address of the server’s own, tells the agent where in the app the person finds it', async () => {
		const tab = await newTab();
		const answer = (await runBrowserHandOver(run({tab, reason: REASON}))).unwrap();
		expect(answer).toContain('Tell them to open “My browser” among their connections in Personal Agent Proxy, and the tab waiting for them there, where they see what you asked');
		expect(answer).not.toContain('http');
	});

	test('hands over no tab of the agent’s, nor without a reason', async () => {
		const tab = await newTab();
		expect((await runBrowserHandOver(run({tab, reason: REASON}, {agentId: 'agent-2'}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('of yours')});
		expect((await runBrowserHandOver(run({tab, reason: ' '}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_hand_over takes tab and reason')});
		expect(browsers()).toEqual([expect.objectContaining({controller: 'agent'})]);
	});

	test('while the person has it, refuses every tool on the tab, saying for which task and why; the agent’s other tabs go on', async () => {
		const tab = await newTab();
		await runBrowserHandOver(run({tab, reason: REASON}));
		const refusal = {
			kind: 'conflict',
			message: `Tab ${tab} was handed to the person for the task “Find the last order”, asking: “${REASON}” Nothing can be done in it until they give it back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
		};

		expect((await runBrowserRead(run({tab}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserOpen(run({tab, url: '/cart'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClick(run({tab, ref: 12}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClose(run({tab}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserHandOver(run({tab, reason: REASON}))).unwrapErr()).toMatchObject(refusal);
		expect(goTo).toHaveBeenCalledTimes(1);
		expect(act).not.toHaveBeenCalled();
		expect(rows.saved).toEqual([]);

		expect(tabOf((await runBrowserOpen(run({url: 'https://shop.example.com/'}))).unwrap())).not.toBe(tab);
		expect(backend.running()).toEqual(['browser-1', 'browser-2']);
	});

	test('an asleep tab is handed over as it is, opened again only once the person comes to it', async () => {
		const tab = await newTab();
		await sweepIdleBrowsers(later());
		expect((await runBrowserHandOver(run({tab, reason: REASON}))).isOk()).toBe(true);
		expect(browsers()).toEqual([expect.objectContaining({controller: 'person', state: 'asleep'})]);
		expect(backend.running()).toEqual([]);
	});

	test('one left unused for 5 minutes is put to sleep, its sign-ins saved, still the person’s', async () => {
		const tab = await newTab();
		await runBrowserHandOver(run({tab, reason: REASON}));
		await sweepIdleBrowsers(later(4));
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(later());
		expect(rows.saved).toHaveLength(1);
		expect(backend.running()).toEqual([]);
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'person', reason: REASON, state: 'asleep', url: 'https://shop.example.com/'});
	});
});

describe('the person taking the tab', () => {
	const take = async (tab: string) => (await takeAgentsTab(profile, tab)).unwrap();
	const giveBack = async (tab: string) => (await finishPersonsTab(profile, tab, 'done')).unwrap();

	test('refuses every tool on it, saying the person took it, till they give it back; the agent’s other tabs go on', async () => {
		const tab = await newTab();
		const other = await newTab('https://bank.example.org/');
		await take(tab);
		const refusal = {
			kind: 'conflict',
			message: `The person took over tab ${tab} for the task “Find the last order” to use it themselves. Nothing can be done in it until they give it back; your other tabs still work. Once it is given back, read the page with browser_read before acting in it, as they may have changed it.`,
		};

		expect((await runBrowserRead(run({tab}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserOpen(run({tab, url: '/cart'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserScreenshot(run({tab}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClick(run({tab, ref: 12}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserType(run({tab, ref: 14, text: 'blue socks'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserSelect(run({tab, ref: 15, option: 'Large'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClose(run({tab}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserHandOver(run({tab, reason: 'Sign in, please.'}))).unwrapErr()).toMatchObject(refusal);
		expect(act).not.toHaveBeenCalled();
		expect(stored).toEqual([]);
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'person', reason: null, agentId: 'agent-1'});

		expect((await runBrowserClick(run({tab: other, ref: 12}))).unwrap()).toBe(`Tab: ${other}\nPage after, at https://bank.example.org/`);
		expect(backend.running()).toEqual(['browser-1', 'browser-2']);
	});

	test('a step under way as the person takes it finishes; the next is refused', async () => {
		const tab = await newTab();
		act.mockImplementationOnce(async (page) => {
			await take(tab);
			return Ok(`Page after, at ${page.url()}`);
		});
		expect((await runBrowserClick(run({tab, ref: 12}))).isOk()).toBe(true);
		expect((await runBrowserClick(run({tab, ref: 12}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining(`The person took over tab ${tab}`)});
		expect(act).toHaveBeenCalledTimes(1);
	});

	test('given back, it is the agent’s again in the same browser, but nothing is done in it until the agent reads the page', async () => {
		const tab = await newTab();
		await take(tab);
		await giveBack(tab);

		expect((await runBrowserClick(run({tab, ref: 12}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: `Tab ${tab} was opened again, or was the person’s, since you last read its page, so its refs may name other elements now and nothing was done: read it with browser_read, then act on the refs it answers with.`,
		});
		expect(act).not.toHaveBeenCalled();
		(await runBrowserRead(run({tab}))).unwrap();
		expect((await runBrowserClick(run({tab, ref: 12}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('one handed over and given back is read first too', async () => {
		const tab = await newTab();
		(await runBrowserHandOver(run({tab, reason: 'Sign in, please.'}))).unwrap();
		await giveBack(tab);

		expect((await runBrowserType(run({tab, ref: 14, text: 'blue socks'}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('since you last read its page')});
		(await runBrowserOpen(run({tab}))).unwrap();
		expect((await runBrowserType(run({tab, ref: 14, text: 'blue socks'}))).isOk()).toBe(true);
	});
});

describe('the thread waiting on a tab', () => {
	const REASON = 'Sign in to the shop, then press Done';
	// A call of the built-in agent's sub-agent, whose task is task-3.
	const inThread = (params: Record<string, unknown>) => run(params, {taskId: 'task-3'});
	const finish = async (tab: string, end: 'done' | 'skipped' | 'closed') => (await finishPersonsTab(profile, tab, end)).unwrap();
	const READ_FIRST = 'Its page may have changed: read it with browser_read before acting in it, then go on from it as they left it.';

	beforeEach(() => {
		threads.set('agent-1/task-4', 'sub-agent-4');
	});

	test('a sub-agent handing a tab over is told it is woken when the person is done, and giving it back wakes it, quoting what it asked', async () => {
		const tab = await newTab('https://shop.example.com/', {taskId: 'task-3'});
		const answer = (await runBrowserHandOver(inThread({tab, reason: REASON}))).unwrap();

		expect(answer).toContain('You are told when they give it back, skip it or close the tab, even after your turn ends, so there is no need to wait');
		expect(answer).not.toContain('Once they say they are done');
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'person', reason: REASON, wakeThreadId: 'sub-agent-3'});

		await finish(tab, 'done');
		expect(woken).toEqual([{threadId: 'sub-agent-3', text: `The person gave tab ${tab} back, done with what you handed it to them for: “${REASON}.” ${READ_FIRST}`}]);
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'agent', reason: null, unread: true, wakeThreadId: null});

		// Given back once, it wakes no one again.
		expect((await finishPersonsTab(profile, tab, 'done')).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect(woken).toHaveLength(1);
	});

	test('an MCP client handing a tab over has no thread here: nothing is noted, it is to wait for the person, and giving it back wakes no one', async () => {
		const tab = await newTab();
		const answer = (await runBrowserHandOver(run({tab, reason: REASON}))).unwrap();

		expect(answer).toContain('Once they say they are done, read it with browser_read and go on from it as they left it.');
		expect(answer).not.toContain('You are told');
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'person', wakeThreadId: null});

		await finish(tab, 'done');
		expect(woken).toEqual([]);
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'agent'});
	});

	test('skipped, the tab is the agent’s again the same way, and its thread is told what it asked wasn’t done', async () => {
		const tab = await newTab('https://shop.example.com/', {taskId: 'task-3'});
		(await runBrowserHandOver(inThread({tab, reason: REASON}))).unwrap();
		await finish(tab, 'skipped');

		expect(woken).toEqual([
			{
				threadId: 'sub-agent-3',
				text: `The person skipped what you handed tab ${tab} to them for, giving it back without doing it: “${REASON}.” It wasn’t done. Go on without it where you can, or say in your answer what is still needed from them. Its page may have changed: read it with browser_read before acting in it.`,
			},
		]);
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'agent', reason: null, unread: true, wakeThreadId: null});
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('the person’s own tab has no step to skip', async () => {
		const {id} = (await openTabForPerson(profile)).unwrap();
		expect((await finishPersonsTab(profile, id, 'skipped')).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('no step of an agent’s in it to skip')});
		expect(rows.browsers.get(id)).toMatchObject({controller: 'person'});
	});

	test('closed by the person, the tab is gone and its thread is told so, to check whether the step was done', async () => {
		const tab = await newTab('https://shop.example.com/', {taskId: 'task-3'});
		(await runBrowserHandOver(inThread({tab, reason: REASON}))).unwrap();
		await finish(tab, 'closed');

		expect(rows.browsers.has(tab)).toBe(false);
		expect(woken).toEqual([
			{
				threadId: 'sub-agent-3',
				text: `The person closed tab ${tab}, which you had handed to them asking: “${REASON}.” It is gone, without their saying whether they did it; what they signed in to in it is kept in the profile. Where you still need it, open a new tab with browser_open {url} and check, then go on; otherwise go on without it, or say in your answer what is still needed from them.`,
			},
		]);
	});

	test('a sub-agent refused a tab the person took is told it is woken when they give it back, and is', async () => {
		const tab = await newTab();
		(await takeAgentsTab(profile, tab)).unwrap();

		expect((await runBrowserClick(inThread({tab, ref: 12}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: `The person took over tab ${tab} for the task “Find the last order” to use it themselves. Nothing can be done in it until they give it back; your other tabs still work. You are told when they do, even after your turn ends: then read the page with browser_read before acting in it, as they may have changed it.`,
		});
		expect(rows.browsers.get(tab)).toMatchObject({wakeThreadId: 'sub-agent-3'});

		await finish(tab, 'done');
		expect(woken).toEqual([{threadId: 'sub-agent-3', text: `The person gave tab ${tab} back, which they had taken over to use themselves. ${READ_FIRST}`}]);
	});

	test('a sub-agent refused a tab the person took while they close it, its sign-ins being saved, is told it is gone', async () => {
		const tab = await newTab();
		(await takeAgentsTab(profile, tab)).unwrap();
		rows.meanwhile.deleteBrowser = async () => (await runBrowserClick(inThread({tab, ref: 12}))).unwrapErr();

		await finish(tab, 'closed');
		expect(rows.browsers.has(tab)).toBe(false);
		expect(woken).toEqual([
			{
				threadId: 'sub-agent-3',
				text: `The person closed tab ${tab}, which they had taken over: it is gone, with whatever was in it. Where you still need a tab, open a new one with browser_open {url}, and go on.`,
			},
		]);
	});

	test('an MCP client refused a tab the person took notes nothing', async () => {
		const tab = await newTab();
		(await takeAgentsTab(profile, tab)).unwrap();
		expect((await runBrowserRead(run({tab}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('Once it is given back, read the page')});
		expect(rows.browsers.get(tab)).toMatchObject({wakeThreadId: null});

		await finish(tab, 'done');
		expect(woken).toEqual([]);
	});

	test('the thread that handed a tab over stays the one woken, another refused it meanwhile being told to wait', async () => {
		const tab = await newTab('https://shop.example.com/', {taskId: 'task-3'});
		(await runBrowserHandOver(inThread({tab, reason: REASON}))).unwrap();

		expect((await runBrowserRead(run({tab}, {taskId: 'task-4'}))).unwrapErr()).toMatchObject({message: expect.stringContaining('Wait for them to say they are done')});
		expect(rows.browsers.get(tab)).toMatchObject({wakeThreadId: 'sub-agent-3'});
		// The one waiting, refused again, is still told it is woken.
		expect((await runBrowserRead(inThread({tab}))).unwrapErr()).toMatchObject({message: expect.stringContaining('You are told when they do')});

		await finish(tab, 'done');
		expect(woken.map((wake) => wake.threadId)).toEqual(['sub-agent-3']);
	});

	test('a waiting tab put to sleep tells no one, and given back later still wakes its thread', async () => {
		const tab = await newTab('https://shop.example.com/', {taskId: 'task-3'});
		(await runBrowserHandOver(inThread({tab, reason: REASON}))).unwrap();
		await sweepIdleBrowsers(later());

		expect(rows.browsers.get(tab)).toMatchObject({state: 'asleep', wakeThreadId: 'sub-agent-3'});
		expect(woken).toEqual([]);

		await finish(tab, 'done');
		expect(woken.map((wake) => wake.threadId)).toEqual(['sub-agent-3']);
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'agent', state: 'asleep'});
	});

	test('a thread gone meanwhile is not told, and the tab is given back all the same', async () => {
		const tab = await newTab('https://shop.example.com/', {taskId: 'task-3'});
		(await runBrowserHandOver(inThread({tab, reason: REASON}))).unwrap();
		gone.add('sub-agent-3');

		await finish(tab, 'done');
		expect(woken).toEqual([]);
		expect(rows.browsers.get(tab)).toMatchObject({controller: 'agent', wakeThreadId: null});
	});
});

describe('putting tabs to sleep', () => {
	test('the sweeper puts a tab left for 5 minutes to sleep, saving its sign-ins and where it is, and leaves one used since', async () => {
		const shop = await newTab('https://shop.example.com/orders');
		remote.remoteAt(cdp(1)).tabs[0]!.title = 'Your orders';
		await sweepIdleBrowsers(later(4));
		expect(backend.running()).toEqual(['browser-1']);

		const bank = await newTab('https://bank.example.org/');
		setBrowser(bank, {lastUsedAt: later(2)});
		await sweepIdleBrowsers(later());
		expect(rows.saved).toHaveLength(1);
		expect(backend.running()).toEqual(['browser-2']);
		expect(rows.browsers.get(shop)).toMatchObject({state: 'asleep', backendId: null, backendRef: null, targetId: null, url: 'https://shop.example.com/orders', title: 'Your orders'});

		await sweepIdleBrowsers(later(8));
		expect(rows.saved).toHaveLength(2);
		expect(backend.running()).toEqual([]);
		expect(browsers().map((browser) => browser.state)).toEqual(['asleep', 'asleep']);
	});

	test('its next use opens it again in a new browser at the page it was at, the sign-ins as last saved, and says so', async () => {
		const tab = await newTab('https://shop.example.com/orders');
		remote.remoteAt(cdp(1)).cookies = [{...SAVED.cookies[0]!, value: 'renewed'}];
		await sweepIdleBrowsers(later());

		const answer = (await runBrowserRead(run({tab}))).unwrap();
		expect(answer).toBe(
			`Tab: ${tab}\nTab ${tab} had no browser any more, as one left unused for 5 minutes is put to sleep, so it was opened again just now at the page it was at, signed in: what was typed into it and its history are gone.\nPage: https://shop.example.com/orders (part 1)`,
		);
		expect(backend.running()).toEqual(['browser-2']);
		expect(remote.state.done.filter((done) => done.startsWith('cookies'))).toEqual(['cookies session', 'cookies session']);
		expect(lastSaved().cookies).toEqual([{...SAVED.cookies[0]!, value: 'renewed'}]);
		expect(browsers()).toEqual([{agentId: 'agent-1', taskId: 'task-1', controller: 'agent', state: 'running', backendRef: 'browser-2', targetId: 'T2-0'}]);
		expect((await runBrowserRead(run({tab}))).unwrap()).toBe(`Tab: ${tab}\nPage: https://shop.example.com/orders (part 1)`);
	});

	test('the sweeper leaves a tab used just as it was putting it to sleep', async () => {
		const tab = await newTab();
		rows.meanwhile.sleepBrowser = async () => setBrowser(tab, {lastUsedAt: later(60)});
		await sweepIdleBrowsers(later());

		expect(backend.running()).toEqual(['browser-1']);
		expect((await runBrowserRead(run({tab}))).unwrap()).toBe(`Tab: ${tab}\nPage: https://shop.example.com/ (part 1)`);
	});

	test('a tab whose browser a backend this server no longer has made sleeps at the page it was last seen at, saving nothing', async () => {
		const tab = await newTab();
		setBrowser(tab, {backendId: 'retired'});
		await sweepIdleBrowsers(later());

		expect(rows.browsers.get(tab)).toMatchObject({state: 'asleep', url: 'https://shop.example.com/'});
		expect(rows.saved).toEqual([]);
	});

	test('a tab that can’t be put to sleep just now is tried again 5 minutes later, not before the others', async () => {
		const tab = await newTab();
		remote.state.reachable = false;
		await sweepIdleBrowsers(later());
		expect(rows.browsers.get(tab)).toMatchObject({state: 'running'});
		expect(rows.browsers.get(tab)!.lastUsedAt.getTime()).toBeGreaterThan(Date.now() - 1_000);

		remote.state.reachable = true;
		await sweepIdleBrowsers(later());
		expect(rows.browsers.get(tab)).toMatchObject({state: 'asleep'});
	});

	test('a tab asleep for a week is deleted', async () => {
		const tab = await newTab();
		await sweepIdleBrowsers(later());
		await sweepIdleBrowsers(later(6 * 24 * 60));
		expect(rows.browsers.has(tab)).toBe(true);

		await sweepIdleBrowsers(later(7 * 24 * 60 + 1));
		expect(rows.browsers.size).toBe(0);
	});
});

describe('closing a tab', () => {
	const renewed = {...SAVED.cookies[0]!, value: 'renewed'};
	const bank = {...SAVED.cookies[0]!, name: 'bank', domain: '.bank.example.org'};

	test('saves what its browser changed of the sign-ins, and closes it', async () => {
		const tab = await newTab();
		remote.remoteAt(cdp(1)).cookies = [renewed];

		expect((await runBrowserClose(run({tab}))).unwrap()).toBe(`Closed tab ${tab}, keeping the sign-ins in the profile.`);
		expect(lastSaved()).toEqual({cookies: [renewed], origins: SAVED.origins});
		expect(backend.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
		expect((await runBrowserClose(run({tab}))).unwrap()).toBe(`There is no tab ${tab} of yours open in this profile’s browser: nothing was closed.`);
	});

	test('leaves the agent’s other tabs', async () => {
		const shop = await newTab();
		const other = await newTab('https://bank.example.org/');

		expect((await runBrowserClose(run({tab: other}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-1']);
		expect((await runBrowserRead(run({tab: shop}))).isOk()).toBe(true);
	});

	test('an asleep tab is deleted, its sign-ins saved as it went to sleep, opening nothing', async () => {
		const tab = await newTab();
		await sweepIdleBrowsers(later());
		expect((await runBrowserClose(run({tab}))).unwrap()).toBe(`Closed tab ${tab}, keeping the sign-ins in the profile.`);
		expect(rows.browsers.size).toBe(0);
		expect(backend.running()).toEqual([]);
		expect(rows.saved).toHaveLength(1);
	});

	test('keeps a sign-in another browser saved meanwhile, and a later change to one cookie wins', async () => {
		const shop = await newTab();
		const other = await newTab('https://bank.example.org/');
		remote.remoteAt(cdp(2)).cookies = [...SAVED.cookies, bank];
		(await runBrowserClose(run({tab: other}))).unwrap();
		expect(lastSaved().cookies).toEqual([...SAVED.cookies, bank]);

		remote.remoteAt(cdp(1)).cookies = [renewed];
		(await runBrowserClose(run({tab: shop}))).unwrap();
		expect(lastSaved().cookies).toEqual([renewed, bank]);
	});

	test('a sign-out stays, though a browser that still has the cookie, never having changed it, saves after', async () => {
		const first = await newTab();
		const second = await newTab();
		remote.remoteAt(cdp(1)).cookies = [];
		(await runBrowserClose(run({tab: first}))).unwrap();
		expect(lastSaved().cookies).toEqual([]);

		(await runBrowserClose(run({tab: second}))).unwrap();
		expect(lastSaved().cookies).toEqual([]);
	});

	test('saves the localStorage of the origins pages are open on, item by item, and leaves the others as saved', async () => {
		const tab = await newTab('https://help.shop.example.com/');
		const device = {origin: 'https://bank.example.org', localStorage: [{name: 'device', value: 'd-1'}]};
		rows.credentials.set('profile-1', `enc:${JSON.stringify({...SAVED, origins: [...SAVED.origins, device]})}`);
		remote.remoteAt(cdp(1)).tabs[0]!.storage = [{name: 'theme', value: 'dark'}];

		(await runBrowserClose(run({tab}))).unwrap();
		expect(lastSaved().origins).toEqual([{origin: 'https://help.shop.example.com', localStorage: [{name: 'theme', value: 'dark'}]}, device]);
	});

	test('a save another came just before reads the sign-ins again, and keeps what that one saved', async () => {
		const tab = await newTab();
		remote.remoteAt(cdp(1)).cookies = [renewed];
		rows.meanwhile.swap = async () => rows.credentials.set('profile-1', `enc:${JSON.stringify({...SAVED, cookies: [...SAVED.cookies, bank]})}`);

		(await runBrowserClose(run({tab}))).unwrap();
		expect(rows.saved).toHaveLength(1);
		expect(lastSaved()).toEqual({cookies: [renewed, bank], origins: SAVED.origins});
	});

	test('a close that comes as another use opens the tab again in a new browser leaves that browser and its row', async () => {
		const tab = await newTab();
		await backend.destroy('browser-1');
		rows.meanwhile.deleteBrowser = async () => (await runBrowserRead(run({tab}))).unwrap();

		expect((await runBrowserClose(run({tab}))).unwrap()).toBe(`There is no tab ${tab} of yours open in this profile’s browser: nothing was closed.`);
		expect(backend.running()).toEqual(['browser-2']);
		expect(browsers()).toEqual([expect.objectContaining({state: 'running', backendRef: 'browser-2'})]);
	});

	test('a deleted agent’s tabs are closed, every one, running or asleep, saving the sign-ins, and other agents’ left', async () => {
		const running = await newTab();
		const asleep = await newTab('https://bank.example.org/');
		setBrowser(asleep, {lastUsedAt: later(-10)});
		await sweepIdleBrowsers();
		const others = await newTab('https://shop.example.com/', {agentId: 'agent-2'});
		remote.remoteAt(cdp(1)).cookies = [renewed];

		(await closeAgentsBrowsers('agent-1')).unwrap();
		expect(rows.browsers.has(running)).toBe(false);
		expect(rows.browsers.has(asleep)).toBe(false);
		expect([...rows.browsers.keys()]).toEqual([others]);
		expect(backend.running()).toEqual(['browser-3']);
		expect(lastSaved().cookies).toEqual([renewed]);
	});

	test('a tab whose browser its service closed already just loses its row, saving nothing', async () => {
		const tab = await newTab();
		await backend.destroy('browser-1');
		expect((await runBrowserClose(run({tab}))).unwrap()).toBe(`Closed tab ${tab}, keeping the sign-ins in the profile.`);
		expect(rows.saved).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});
});

describe('calls at once', () => {
	test('two uses of an asleep tab at once open one browser for it', async () => {
		const tab = await newTab();
		await sweepIdleBrowsers(later());
		const read = await Promise.all([runBrowserRead(run({tab})), runBrowserRead(run({tab}))]);

		expect(read.map((answer) => answer.isOk())).toEqual([true, true]);
		expect(backend.running()).toEqual(['browser-2']);
	});

	test('two new tabs at once each get a browser of their own', async () => {
		const opened = await Promise.all([runBrowserOpen(run({url: 'https://shop.example.com/'})), runBrowserOpen(run({url: 'https://bank.example.org/'}))]);

		expect(opened.map((answer) => answer.unwrap().split('\n')[1])).toEqual(['Page: https://shop.example.com/ (part 1)', 'Page: https://bank.example.org/ (part 1)']);
		expect(backend.running()).toHaveLength(2);
	});
});

import {beforeEach, describe, expect, mock, test} from 'bun:test';
import type {Page} from 'playwright-core';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

import type {BlobFile, BlobOwner} from '../../blobs/blobs';
import type {Step} from './act';
import {fakeBrowserRows, fakeRemoteBrowsers} from './fake-browser';
import type {Screenshot} from './screenshot';

/**
 * A browser profile's tools on the fake browser backend, with the database's rows kept in memory,
 * the browser Playwright reaches stood in for by one that keeps its tabs and cookies
 * (fake-browser.ts), and the page itself (page.ts: going somewhere, reading it; act.ts: acting on
 * it) by one that records what it was asked, so the tabs are what is tested: which tab a task's
 * tools work in, when a browser and a tab are opened, who may use them, and what is saved as they
 * close.
 */

// The tasks: task-1 and task-2 under way, sub-1 a sub-task of task-1, done finished.
type Task = {id: string; parentId: string | null; title: string; lastActiveAt: Date; finishedAt: Date | null};
const tasks = new Map<string, Task>(
	[
		{id: 'task-1', parentId: null, title: 'Find the last order'},
		{id: 'task-2', parentId: null, title: 'Check the account'},
		{id: 'sub-1', parentId: 'task-1', title: 'Read the order page'},
		{id: 'done', parentId: null, title: 'An old task', finishedAt: new Date('2026-11-01T00:00:00Z')},
	].map((task) => [task.id, {lastActiveAt: new Date(), finishedAt: null, ...task}]),
);

const rows = fakeBrowserRows((taskId) => (tasks.get(taskId)?.finishedAt ?? null) !== null);
mock.module('@proxy/db/browser-session', () => rows.module);

mock.module('@proxy/db/task', () => ({getHoldingTask: async (_orgId: string, taskId: string) => Ok(tasks.get(taskId) ?? null)}));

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
	name: 'Shopping' as string | null,
	defaults: [{actionId: 'read'}],
	credential: null as string | null,
	credentialRejectedAt: null as Date | null,
};

const updateConnectionCredential = mock(async () => Ok(true));

mock.module('@proxy/db/connection', () => ({updateConnectionCredential, getConnectionWithCredentialById: async () => Ok({...profile})}));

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
// is recorded with `keep`.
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

const {runBrowserClick, runBrowserClose, runBrowserHandOver, runBrowserOpen, runBrowserRead, runBrowserScreenshot, runBrowserSelect, runBrowserType} = await import('./tools');
const {sweepIdleBrowsers} = await import('./sweeper');
const {closeBeforeMove} = await import('./sessions');

const signedIn = {agentId: 'agent-1', orgId: 'org-1', ownerUserId: 'user-1', providerId: 'claude', name: 'Claude', orgSlug: 'acme', experiments: []};

const CDP = 'wss://browsers.test/browser-1';

function run(taskId: string, params: Record<string, unknown> = {}) {
	return {caller: {agent: signedIn, via: 'mcp' as const, taskId}, connection: {...profile}, params};
}

// The profile's browser's tabs, as their rows have them.
function tabs() {
	const session = rows.session('profile-1');
	return session === null ? [] : rows.tabsOf(session.id).map(({targetId, heldByTaskId, controller}) => ({targetId, heldByTaskId, controller}));
}

// The ids of the tabs open in the browser at `cdpUrl`.
function open(cdpUrl = CDP) {
	return remote.remoteAt(cdpUrl).tabs.map((tab) => tab.targetId);
}

// A tab of the person's own, as they open on the profile's page.
function personsTab(targetId: string) {
	remote.remoteAt(CDP).tabs.push({targetId, url: 'https://accounts.example.org/', title: '', openerId: null, storage: []});
	return rows.record({sessionId: rows.session('profile-1')!.id, targetId, heldByTaskId: null, openedByUserId: 'user-1', controller: 'person'});
}

function setTab(targetId: string, change: Record<string, unknown>) {
	const tab = [...rows.tabs.values()].find((each) => each.targetId === targetId)!;
	rows.tabs.set(tab.id, {...tab, ...change});
}

beforeEach(() => {
	mock.clearAllMocks();
	rows.clear();
	remote.clear();
	backend = fakeBrowserBackend();
	profile.credential = `enc:${JSON.stringify(SAVED)}`;
	profile.name = 'Shopping';
	stored.length = 0;
	delete mockEnv.APP_URL;
});

describe('opening a page', () => {
	test('starts a browser, the sign-ins restored into it, makes its first tab the task’s, and answers with the page asked for', async () => {
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}))).unwrap()).toBe('Page: https://shop.example.com/account (part 1)');

		expect(backend.running()).toEqual(['browser-1']);
		expect(tabs()).toEqual([{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'}]);
		expect(remote.state.done).toContain('cookies session');
		expect(open()).toEqual(['T1-0']);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://shop.example.com/account']);
		expect(readPage.mock.calls.map(([, part]) => part)).toEqual([1]);
	});

	test('starts a profile never used empty, signed in nowhere', async () => {
		profile.credential = null;
		expect((await runBrowserOpen(run('task-1', {url: 'example.org'}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-1']);
		expect(remote.state.done.filter((done) => done.startsWith('cookies'))).toEqual([]);
	});

	test('without an address, opens no tab, which would be at no page; with one open, answers with its page again', async () => {
		expect((await runBrowserOpen(run('task-1'))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('give url, the whole address of the page to open')});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}));
		expect((await runBrowserOpen(run('task-1'))).unwrap()).toBe('Page: https://shop.example.com/account (part 1)');
		expect(goTo).toHaveBeenCalledTimes(1);
	});

	test('a path opens no tab, there being no page to go on from; in the task’s tab, it goes on from its page', async () => {
		expect((await runBrowserOpen(run('task-1', {url: '/orders'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('This task has no tab open')});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}));
		expect((await runBrowserOpen(run('task-1', {url: '/orders'}))).unwrap()).toBe('Page: https://shop.example.com/orders (part 1)');
	});

	test('goes on in the tab the task, or the task above a sub-task, has open, restoring nothing again', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const used = rows.session('profile-1')!.lastUsedAt;
		await Bun.sleep(5);
		expect((await runBrowserOpen(run('sub-1', {url: '/orders'}))).unwrap()).toBe('Page: https://shop.example.com/orders (part 1)');

		expect(backend.running()).toEqual(['browser-1']);
		expect(remote.state.done.filter((done) => done.startsWith('cookies'))).toHaveLength(1);
		expect(tabs()).toEqual([{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'}]);
		expect(rows.session('profile-1')!.lastUsedAt > used).toBe(true);
	});

	test('another task opens a tab of its own in the same browser, and each goes on in its own', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/orders'}));
		expect((await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}))).unwrap()).toBe('Page: https://bank.example.org/ (part 1)');

		expect(backend.running()).toEqual(['browser-1']);
		expect(tabs()).toEqual([
			{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'},
			{targetId: 'T1-2', heldByTaskId: 'task-2', controller: 'agent'},
		]);
		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://shop.example.com/orders (part 1)');
		expect((await runBrowserRead(run('task-2'))).unwrap()).toBe('Page: https://bank.example.org/ (part 1)');
		expect(remote.state.done.filter((done) => done.startsWith('cookies'))).toHaveLength(1);
	});

	test('a finished task’s tab is not taken over: the next task opens its own beside it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		setTab('T1-0', {heldByTaskId: 'done'});

		expect((await runBrowserRead(run('task-2'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});
		expect((await runBrowserOpen(run('task-2', {url: 'https://shop.example.com/cart'}))).isOk()).toBe(true);
		expect(tabs()).toEqual([
			{targetId: 'T1-0', heldByTaskId: 'done', controller: 'agent'},
			{targetId: 'T1-2', heldByTaskId: 'task-2', controller: 'agent'},
		]);
	});

	test('a tab of the person’s own keeps no agent out: they browse beside it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await personsTab('P-1');
		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://shop.example.com/ (part 1)');
		expect((await runBrowserOpen(run('task-2', {url: 'https://shop.example.com/'}))).isOk()).toBe(true);
	});

	test('a tab a page of the task’s opened is the task’s newest, gone on in until it closes, then the one before', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		const popup = remote.popUp(CDP, 'T1-0', 'https://pay.example.net/checkout');
		remote.popUp(CDP, 'T1-2', 'https://bank.example.org/help');

		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://pay.example.net/checkout (part 1)');
		expect(tabs()).toContainEqual({targetId: popup.targetId, heldByTaskId: 'task-1', controller: 'agent'});
		const nested = remote.popUp(CDP, popup.targetId, 'https://pay.example.net/3ds');
		expect((await runBrowserRead(run('sub-1'))).unwrap()).toBe('Page: https://pay.example.net/3ds (part 1)');
		expect(tabs()).toContainEqual({targetId: nested.targetId, heldByTaskId: 'task-1', controller: 'agent'});

		remote.remoteAt(CDP).tabs = remote.remoteAt(CDP).tabs.filter((tab) => tab.targetId !== nested.targetId && tab.targetId !== popup.targetId);
		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://shop.example.com/ (part 1)');
		expect(tabs().map((tab) => tab.targetId)).not.toContain(popup.targetId);
		expect((await runBrowserRead(run('task-2'))).unwrap()).toBe('Page: https://bank.example.org/help (part 1)');
	});

	test('a tab the site or the person closed is gone: the task opens another with an address', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		remote.remoteAt(CDP).tabs = [];
		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});
		expect(tabs()).toEqual([]);

		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).isOk()).toBe(true);
		expect(tabs()).toEqual([{targetId: 'T1-2', heldByTaskId: 'task-1', controller: 'agent'}]);
	});

	test('opens any site’s page, and refuses what is no web page’s address before a browser is started for it', async () => {
		expect((await runBrowserOpen(run('task-1', {url: 'javascript:alert(1)'}))).unwrapErr()).toMatchObject({
			kind: 'validation_error',
			message: expect.stringContaining('is not the address of a web page'),
		});
		expect(backend.running()).toEqual([]);

		expect((await runBrowserOpen(run('task-1', {url: 'https://other.example.org/a'}))).isOk()).toBe(true);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://other.example.org/a']);
	});

	test('starts another browser where the service closed the one the task’s tab was in', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await backend.destroy('browser-1');
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-2']);
		expect(remote.state.done.filter((done) => done.startsWith('cookies'))).toHaveLength(2);
		expect(tabs()).toEqual([{targetId: 'T2-0', heldByTaskId: 'task-1', controller: 'agent'}]);
	});

	test('a page that won’t open is the agent’s to read', async () => {
		goTo.mockResolvedValueOnce(realPage.addressOf('/orders', 'about:blank').map(() => undefined));
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
		expect(readPage).not.toHaveBeenCalled();
	});
});

describe('reading the page again', () => {
	test('reads the part asked for of the page the task’s tab is at', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserRead(run('task-1', {part: 2}))).unwrap()).toBe('Page: https://shop.example.com/ (part 2)');
		expect((await runBrowserRead(run('task-1', {part: 0}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
	});

	test('with no tab open, says to open one, and starts nothing', async () => {
		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: expect.stringContaining('This task has no tab open in this profile’s browser: open a page with browser_open first.'),
		});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserRead(run('task-2'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});
		expect(tabs()).toHaveLength(1);
	});
});

describe('taking a screenshot', () => {
	test('makes a blob of the agent’s of a picture of the page the task’s tab is at, named for its host and when', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserScreenshot(run('task-1'))).unwrap();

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
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserScreenshot(run('task-1', {whole: true}))).unwrap()).toStartWith('Took a screenshot of the whole page:');
		expect(screenshotPage.mock.calls.map(([, whole]) => whole)).toEqual([true]);
		expect((await runBrowserScreenshot(run('task-1', {whole: 'yes'}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
	});

	test('of another site’s page, is named for that site, and of a page with no host, a screenshot', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		screenshotPage.mockResolvedValueOnce(Ok({png: new Uint8Array([1]), title: 'Sign in', url: 'https://accounts.example.org/signin'}));
		expect((await runBrowserScreenshot(run('task-1'))).unwrap()).toMatch(/^Name: accounts\.example\.org .*\.png$/m);

		screenshotPage.mockResolvedValueOnce(Ok({png: new Uint8Array([1]), title: '', url: 'about:blank'}));
		expect((await runBrowserScreenshot(run('task-1'))).unwrap()).toMatch(/^Name: Screenshot .*\.png$/m);
	});

	test('with no tab open, says to open one, and pictures nothing', async () => {
		expect((await runBrowserScreenshot(run('task-1'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});
		expect(backend.running()).toEqual([]);
		expect(screenshotPage).not.toHaveBeenCalled();
		expect(stored).toEqual([]);
	});
});

describe('acting on the page', () => {
	test('clicks, types and chooses on the page the task’s tab is at, by ref, answering with the page after', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		expect((await runBrowserClick(run('task-1', {ref: 12}))).unwrap()).toBe('Page after, at https://shop.example.com/');
		expect((await runBrowserType(run('task-1', {ref: '14', text: 'blue socks', submit: true}))).isOk()).toBe(true);
		expect((await runBrowserType(run('task-1', {ref: 14, text: ''}))).isOk()).toBe(true);
		expect((await runBrowserSelect(run('task-2', {ref: 15, option: 'Large'}))).unwrap()).toBe('Page after, at https://bank.example.org/');

		expect(act.mock.calls.map(([, step]) => step)).toEqual([
			{kind: 'click', ref: 12},
			{kind: 'type', ref: 14, text: 'blue socks', submit: true},
			{kind: 'type', ref: 14, text: '', submit: false},
			{kind: 'select', ref: 15, option: 'Large'},
		]);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('a tab a click opened is the task’s at once, held by the task holding the tab, and gone on in once the tab that opened it closes', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		act.mockImplementationOnce(async (page, _step, keep) => {
			// A sign-in's popup, after which the page that opened it closes, so the browser no longer says what opened it.
			const popup = remote.popUp(CDP, 'T1-0', 'https://accounts.example.org/oauth');
			const opened = page
				.context()
				.pages()
				.find((each) => each.url() === popup.url)!;
			(await keep(opened)).unwrap();
			remote.remoteAt(CDP).tabs = remote.remoteAt(CDP).tabs.filter((tab) => tab.targetId !== 'T1-0');
			popup.openerId = null;
			return Ok(`Page after, at ${opened.url()}`);
		});
		expect((await runBrowserClick(run('sub-1', {ref: 12}))).unwrap()).toBe('Page after, at https://accounts.example.org/oauth');
		expect(tabs()).toEqual([
			{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'},
			{targetId: 'T1-2', heldByTaskId: 'task-1', controller: 'agent'},
		]);

		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://accounts.example.org/oauth (part 1)');
		expect(tabs()).toEqual([{targetId: 'T1-2', heldByTaskId: 'task-1', controller: 'agent'}]);
	});

	test('with no tab open, says to open one, and starts nothing', async () => {
		expect((await runBrowserClick(run('task-1', {ref: 12}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: expect.stringContaining('This task has no tab open in this profile’s browser: open a page with browser_open first.'),
		});
		expect(backend.running()).toEqual([]);
		expect(act).not.toHaveBeenCalled();
	});

	test('refuses what isn’t a ref, or typing without text, saying what each takes', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserClick(run('task-1', {ref: 'Place order'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_click takes ref')});
		expect((await runBrowserType(run('task-1', {ref: 14}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_type takes ref and text')});
		expect((await runBrowserSelect(run('task-1', {ref: 15}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_select takes ref and option')});
		expect(act).not.toHaveBeenCalled();
	});
});

describe('handing a tab to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	test('makes the task’s tab the person’s, with why, the task still holding it, and answers with the link to send them', async () => {
		mockEnv.APP_URL = 'https://app.example.com';
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserHandOver(run('task-1', {reason: `  ${REASON} `}))).unwrap();

		expect(answer).toContain('The tab is the person’s now, open on the page it was at.');
		expect(answer).toContain('Send them this link, the profile’s page: https://app.example.com/acme/connections/profile-1, where they see what you asked');
		expect(answer).toContain('Nothing can be done in this task’s tabs until it is given back');
		expect(answer).toContain('other tasks go on in theirs meanwhile. Once they say they are done, read the page with browser_read');
		expect([...rows.tabs.values()]).toEqual([expect.objectContaining({controller: 'person', reason: REASON, heldByTaskId: 'task-1'})]);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('of a profile shared with other members, says it is handed to all of them, any of whom can take it, with the profile’s page to send', async () => {
		mockEnv.APP_URL = 'https://app.example.com';
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserHandOver({...run('task-1', {reason: REASON}), connection: {...profile, shares: [{userId: 'user-2'}]}})).unwrap();
		expect(answer).toContain('The tab is handed over, open on the page it was at, to the people this profile is shared with, the person among them: any of them can take it and give it back.');
		expect(answer).toContain('Send them this link, the profile’s page: https://app.example.com/acme/connections/profile-1');

		setTab('T1-0', {controller: 'agent', reason: null});
		expect((await runBrowserHandOver({...run('task-1', {reason: REASON}), connection: {...profile, sharedWithEveryone: true}})).unwrap()).toContain('to the people this profile is shared with');
	});

	test('without an address of the server’s own, tells the agent where in the app the person finds it, by the profile’s name', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrap();
		expect(answer).toContain('Tell them to open “Shopping” among their connections in Personal Agent Proxy, where they see what you asked');
		expect(answer).not.toContain('http');

		setTab('T1-0', {controller: 'agent', reason: null});
		profile.name = null;
		expect((await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrap()).toContain('Tell them to open “My browser” among their connections');
	});

	test('hands over the task’s newest tab, a popup its page opened, and a sub-task the tab the task above it holds', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const popup = remote.popUp(CDP, 'T1-0', 'https://accounts.example.org/oauth');
		expect((await runBrowserHandOver(run('sub-1', {reason: REASON}))).isOk()).toBe(true);
		expect(tabs()).toEqual([
			{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'},
			{targetId: popup.targetId, heldByTaskId: 'task-1', controller: 'person'},
		]);
	});

	test('with no tab open, says to open one, and hands nothing over; nor without a reason', async () => {
		expect((await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserHandOver(run('task-1', {reason: ' '}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_hand_over takes reason')});
		expect((await runBrowserHandOver(run('task-2', {reason: REASON}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});
		expect(tabs()).toEqual([{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'}]);
	});

	test('while the person has it, refuses every tool of the task and its sub-tasks, saying who handed it over and why; other tasks go on in theirs', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		const refusal = {
			kind: 'conflict',
			message: `This task’s tab in the profile’s browser was handed by the task “Find the last order” to the person, asking: “${REASON}” Nothing can be done in this task’s tabs until it is given back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
		};

		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserOpen(run('task-1', {url: '/cart'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/cart'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClick(run('task-1', {ref: 12}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClose(run('task-1'))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserRead(run('sub-1'))).unwrapErr()).toMatchObject(refusal);
		expect(goTo).toHaveBeenCalledTimes(1);
		expect(act).not.toHaveBeenCalled();
		expect(updateConnectionCredential).not.toHaveBeenCalled();

		expect((await runBrowserOpen(run('task-2', {url: 'https://shop.example.com/'}))).unwrap()).toBe('Page: https://shop.example.com/ (part 1)');
		expect(tabs()).toHaveLength(2);
	});

	test('the refusal says nothing of when, which input in the live view moves, and of a shared profile, that the people it is shared with have it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		setTab('T1-0', {lastUsedAt: new Date(Date.now() - 20 * 60_000)});
		const before = (await runBrowserRead(run('task-1'))).unwrapErr();
		(await rows.module.touchBrowserTab([...rows.tabs.keys()][0]!)).unwrap();
		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toEqual(before);
		expect(before).toMatchObject({message: expect.not.stringContaining('ago')});

		const shared = {...run('task-1'), connection: {...profile, sharedWithEveryone: true}};
		expect((await runBrowserRead(shared)).unwrapErr()).toMatchObject({
			message: expect.stringContaining('was handed by the task “Find the last order” to the people this profile is shared with, the person among them, asking:'),
		});
	});

	test('the sweeper leaves a handed-over tab for half an hour, then saves what the browser holds and closes it, and the browser with it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		await sweepIdleBrowsers(new Date(Date.now() + 29 * 60_000));
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 31 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
		expect(rows.tabs.size).toBe(0);
	});
});

describe('closing the task’s tabs', () => {
	test('saves what the browser holds, keeping what was saved of origins no page is open on, closes the task’s tabs, and the browser once none is left', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const popup = remote.popUp(CDP, 'T1-0', 'about:blank');
		const renewed = [{...SAVED.cookies[0]!, value: 'renewed'}];
		remote.remoteAt(CDP).cookies = renewed;

		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('Closed this task’s tab, keeping the sign-ins in the profile.');
		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'profile-1',
			credential: `enc:${JSON.stringify({cookies: renewed, origins: [{origin: 'https://shop.example.com', localStorage: []}, ...SAVED.origins]})}`,
		});
		expect(remote.state.done).toEqual(expect.arrayContaining(['close T1-0', `close ${popup.targetId}`]));
		expect(backend.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('This task had no tab of its own open in this profile’s browser.');
	});

	test('leaves other tasks’ tabs, and the person’s, and the browser they are in', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		await personsTab('P-1');

		expect((await runBrowserClose(run('task-2'))).unwrap()).toBe('Closed this task’s tab, keeping the sign-ins in the profile.');
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(open()).toEqual(['T1-0', 'P-1']);
		expect(tabs().map((tab) => tab.targetId)).toEqual(['T1-0', 'P-1']);
		expect(backend.running()).toEqual(['browser-1']);
		expect((await runBrowserRead(run('task-1'))).isOk()).toBe(true);
	});

	test('a sub-task closes only tabs it holds itself, leaving the tab of the task above it to that task', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserClose(run('sub-1'))).unwrap()).toBe(
			'This task had no tab of its own open in this profile’s browser. The tab it works in is the task above it’s, left open for that task to close.',
		);
		expect(open()).toEqual(['T1-0']);
		expect(updateConnectionCredential).not.toHaveBeenCalled();

		// A tab its own click opened is the task above it's too, as the tab that opened it is.
		remote.popUp(CDP, 'T1-0', 'https://pay.example.net/checkout');
		await runBrowserRead(run('sub-1'));
		expect((await runBrowserClose(run('sub-1'))).unwrap()).toContain('This task had no tab of its own open');
		expect(open()).toHaveLength(2);

		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('Closed this task’s 2 tabs, keeping the sign-ins in the profile.');
		expect(backend.running()).toEqual([]);
	});

	test('keeps what was saved meanwhile of origins no page is open on, reading the credential as it is when saving', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const closing = run('task-1');
		const savedMeanwhile = {...SAVED, origins: [...SAVED.origins, {origin: 'https://bank.example.org', localStorage: [{name: 'device', value: 'd-1'}]}]};
		profile.credential = `enc:${JSON.stringify(savedMeanwhile)}`;

		(await runBrowserClose(closing)).unwrap();
		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'profile-1',
			credential: expect.stringContaining('"origin":"https://bank.example.org"'),
		});
	});

	test('a browser its service closed already just loses its rows, saving nothing', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await backend.destroy('browser-1');
		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('This task had no tab of its own open in this profile’s browser.');
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(rows.sessions.size).toBe(0);
	});

	test('the sweeper closes a task’s tab left for 5 minutes, saving, and leaves a newer one and the browser it is in', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await sweepIdleBrowsers(new Date(Date.now() + 4 * 60_000));
		expect(open()).toEqual(['T1-0']);

		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		setTab('T1-2', {lastUsedAt: new Date(Date.now() + 2 * 60_000)});
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(open()).toEqual(['T1-2']);
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 8 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(2);
		expect(backend.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
	});

	test('the sweeper closes a finished task’s tabs at once, and leaves the person’s for half an hour', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await personsTab('P-1');
		setTab('T1-0', {heldByTaskId: 'done'});
		await sweepIdleBrowsers();
		expect(open()).toEqual(['P-1']);
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 31 * 60_000));
		expect(backend.running()).toEqual([]);
		expect(updateConnectionCredential).toHaveBeenCalledTimes(2);
	});

	test('the sweeper leaves a tab used again since it listed it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const {closeLeftTabs} = await import('./sessions');
		const listed = [...rows.tabs.values()];
		await runBrowserRead(run('task-1'));
		setTab('T1-0', {lastUsedAt: new Date(Date.now() + 1_000)});
		(await closeLeftTabs(rows.session('profile-1')!, {...profile}, listed)).unwrap();
		expect(open()).toEqual(['T1-0']);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('the sweeper leaves a tab used just as it was closing it, and closes the others it listed', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		const paused = rows.pauseNext('deleteBrowserTabsAsListed');
		const sweeping = sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		await paused.reached;
		setTab('T1-2', {lastUsedAt: new Date(Date.now() + 1_000)});
		paused.release();
		await sweeping;

		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(open()).toEqual(['T1-2']);
		expect(tabs()).toEqual([{targetId: 'T1-2', heldByTaskId: 'task-2', controller: 'agent'}]);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('the sweeper just drops the rows of a browser a backend this server no longer has made, which it can’t reach', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const session = rows.session('profile-1')!;
		rows.sessions.set(session.id, {...session, backendId: 'retired'});
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));

		expect(rows.sessions.size).toBe(0);
		expect(rows.tabs.size).toBe(0);
		expect(updateConnectionCredential).not.toHaveBeenCalled();
	});

	test('the sweeper saves and closes a browser left with no tabs for a minute', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		rows.tabs.clear();
		await sweepIdleBrowsers(new Date(Date.now() + 30_000));
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 2 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
	});

	test('two sweeping at once close a tab once, harmlessly', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const later = new Date(Date.now() + 6 * 60_000);
		await Promise.all([sweepIdleBrowsers(later), sweepIdleBrowsers(later)]);
		expect(backend.running()).toEqual([]);
		expect(rows.sessions.size).toBe(0);
	});

	test('moving the profile closes its browser, every tab of it, saving what it holds first', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		await closeBeforeMove({...profile});
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend.running()).toEqual([]);
		expect(rows.tabs.size).toBe(0);
	});
});

describe('calls at once', () => {
	test('a tab another task opens as a call reads the browser is not taken for closed', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const paused = rows.pauseNext('listBrowserTabs');
		const reading = runBrowserRead(run('task-1'));
		await paused.reached;
		expect((await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}))).isOk()).toBe(true);
		paused.release();

		expect((await reading).unwrap()).toBe('Page: https://shop.example.com/ (part 1)');
		expect(tabs()).toEqual([
			{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'},
			{targetId: 'T1-2', heldByTaskId: 'task-2', controller: 'agent'},
		]);
		expect((await runBrowserRead(run('task-2'))).unwrap()).toBe('Page: https://bank.example.org/ (part 1)');
	});

	test('a tab opened as another call closes the browser’s last is opened in a browser started again', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const paused = rows.pauseNext('createBrowserTab');
		const opening = runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		await paused.reached;
		expect((await runBrowserClose(run('task-1'))).unwrap()).toContain('Closed this task’s tab');
		expect(backend.running()).toEqual([]);
		paused.release();

		expect((await opening).unwrap()).toBe('Page: https://bank.example.org/ (part 1)');
		expect(backend.running()).toEqual(['browser-2']);
		expect(tabs()).toEqual([{targetId: 'T2-0', heldByTaskId: 'task-2', controller: 'agent'}]);
		expect(rows.tabs.size).toBe(1);
	});

	test('a browser whose last tab closes as another call opens one is kept, with that tab', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const paused = rows.pauseNext('deleteBrowserSessionWithoutTabs');
		const closing = runBrowserClose(run('task-1'));
		await paused.reached;
		expect((await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}))).isOk()).toBe(true);
		paused.release();
		(await closing).unwrap();

		expect(backend.running()).toEqual(['browser-1']);
		expect(tabs()).toEqual([{targetId: 'T1-2', heldByTaskId: 'task-2', controller: 'agent'}]);
	});

	test('two calls of one task opening its first tab at once go on in one, the other closed', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const paused = rows.pauseNext('createBrowserTab');
		const first = runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		await paused.reached;
		expect((await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/help'}))).isOk()).toBe(true);
		paused.release();

		expect((await first).unwrap()).toBe('Page: https://bank.example.org/ (part 1)');
		expect(tabs()).toEqual([
			{targetId: 'T1-0', heldByTaskId: 'task-1', controller: 'agent'},
			{targetId: 'T1-3', heldByTaskId: 'task-2', controller: 'agent'},
		]);
		expect(open()).toEqual(['T1-0', 'T1-3']);
		expect(remote.state.done).toContain('close T1-2');
	});
});

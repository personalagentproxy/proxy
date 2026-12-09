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
 * it) by one that records what it was asked, so the browsers are what is tested: which a task's
 * tools work in, when one is started, who may use it, and what is saved as it closes.
 */

// The tasks: task-1 and task-2 under way, sub-1 a sub-task of task-1, done finished, and after a sub-task of it.
type Task = {id: string; parentId: string | null; title: string; lastActiveAt: Date; finishedAt: Date | null};
const tasks = new Map<string, Task>(
	[
		{id: 'task-1', parentId: null, title: 'Find the last order'},
		{id: 'task-2', parentId: null, title: 'Check the account'},
		{id: 'sub-1', parentId: 'task-1', title: 'Read the order page'},
		{id: 'done', parentId: null, title: 'An old task', finishedAt: new Date('2026-11-01T00:00:00Z')},
		{id: 'after', parentId: 'done', title: 'Left over'},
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

// The screens the profiles' people set, by their user's id.
const screens = new Map<string, {width: number; height: number}>([['user-1', {width: 1512, height: 982}]]);
mock.module('@proxy/db/user', () => ({getUserScreen: async (userId: string) => Ok(screens.get(userId) ?? null)}));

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

const {runBrowserClick, runBrowserClose, runBrowserHandOver, runBrowserOpen, runBrowserRead, runBrowserScreenshot, runBrowserSelect, runBrowserType} = await import('./tools');
const {sweepIdleBrowsers} = await import('./sweeper');

const signedIn = {agentId: 'agent-1', orgId: 'org-1', ownerUserId: 'user-1', providerId: 'claude', name: 'Claude', orgSlug: 'acme', experiments: []};

// Where the browser the backend made `n`th is reached.
const cdp = (n: number) => `wss://browsers.test/browser-${n}`;

function run(taskId: string, params: Record<string, unknown> = {}) {
	return {caller: {agent: signedIn, via: 'mcp' as const, taskId}, connection: {...profile}, params};
}

// The profile's browsers, as their rows have them.
function browsers() {
	return rows.ofProfile('profile-1').map(({taskId, controller, backendRef, targetId}) => ({taskId, controller, backendRef, targetId}));
}

// The ids of the tabs open in the browser made `n`th.
function open(n = 1) {
	return remote.remoteAt(cdp(n)).tabs.map((tab) => tab.targetId);
}

function setBrowser(taskId: string, change: Partial<BrowserSessionRow>) {
	const browser = rows.ofProfile('profile-1').find((each) => each.taskId === taskId)!;
	rows.browsers.set(browser.id, {...browser, ...change});
}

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
	delete mockEnv.APP_URL;
});

describe('opening a page', () => {
	test('starts a browser of the task’s own, the sign-ins restored into it, browses in its first tab, and answers with the page asked for', async () => {
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}))).unwrap()).toBe('Page: https://shop.example.com/account (part 1)');

		expect(backend.running()).toEqual(['browser-1']);
		// At the screen of the person whose profile it is.
		expect(backend.created).toEqual([{tenant: 'org-1', sessionId: expect.any(String), screen: {width: 1512, height: 982}}]);
		expect(browsers()).toEqual([{taskId: 'task-1', controller: 'agent', backendRef: 'browser-1', targetId: 'T1-0'}]);
		expect(restored()).toEqual(['cookies session']);
		expect(open()).toEqual(['T1-0']);
		// One connection restoring the sign-ins, one browsing in the tab.
		expect(remote.state.connectedTo).toHaveLength(2);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://shop.example.com/account']);
		expect(readPage.mock.calls.map(([, part]) => part)).toEqual([1]);
	});

	test('starts a browser at no screen in particular for a person who set none', async () => {
		screens.delete('user-1');
		expect((await runBrowserOpen(run('task-1', {url: 'example.org'}))).isOk()).toBe(true);
		expect(backend.created).toEqual([{tenant: 'org-1', sessionId: expect.any(String)}]);
		screens.set('user-1', {width: 1512, height: 982});
	});

	test('starts a profile never used empty, signed in nowhere', async () => {
		rows.credentials.set('profile-1', null);
		expect((await runBrowserOpen(run('task-1', {url: 'example.org'}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-1']);
		expect(restored()).toEqual([]);
	});

	test('without an address, starts no browser, whose tab would be at no page; with one open, answers with its page again', async () => {
		expect((await runBrowserOpen(run('task-1'))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('give url, the whole address of the page to open')});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}));
		expect((await runBrowserOpen(run('task-1'))).unwrap()).toBe('Page: https://shop.example.com/account (part 1)');
		expect(goTo).toHaveBeenCalledTimes(1);
	});

	test('a path starts no browser, there being no page to go on from; in the task’s tab, it goes on from its page', async () => {
		expect((await runBrowserOpen(run('task-1', {url: '/orders'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('This task has no tab open')});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}));
		expect((await runBrowserOpen(run('task-1', {url: '/orders'}))).unwrap()).toBe('Page: https://shop.example.com/orders (part 1)');
	});

	test('a sub-task goes on in the browser of the task above it, restoring nothing again', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserOpen(run('sub-1', {url: '/orders'}))).unwrap()).toBe('Page: https://shop.example.com/orders (part 1)');

		expect(backend.running()).toEqual(['browser-1']);
		expect(restored()).toHaveLength(1);
		expect(browsers()).toEqual([expect.objectContaining({taskId: 'task-1'})]);
	});

	test('another task starts a browser of its own, with the sign-ins as last saved, and each goes on in its own', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/orders'}));
		expect((await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}))).unwrap()).toBe('Page: https://bank.example.org/ (part 1)');

		expect(backend.running()).toEqual(['browser-1', 'browser-2']);
		expect(browsers()).toEqual([
			{taskId: 'task-1', controller: 'agent', backendRef: 'browser-1', targetId: 'T1-0'},
			{taskId: 'task-2', controller: 'agent', backendRef: 'browser-2', targetId: 'T2-0'},
		]);
		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://shop.example.com/orders (part 1)');
		expect((await runBrowserRead(run('task-2'))).unwrap()).toBe('Page: https://bank.example.org/ (part 1)');
		expect(restored()).toEqual(['cookies session', 'cookies session']);
	});

	test('a sub-task of a finished task doesn’t work in that task’s browser: it starts its own', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		setBrowser('task-1', {taskId: 'done'});

		expect((await runBrowserRead(run('after'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});
		expect((await runBrowserOpen(run('after', {url: 'https://shop.example.com/cart'}))).isOk()).toBe(true);
		expect(browsers().map((browser) => browser.taskId)).toEqual(['done', 'after']);
	});

	test('a tab the site closed is gone: the task opens another in its browser with an address', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		remote.remoteAt(cdp(1)).tabs = [];
		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});

		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-1']);
		expect(browsers()).toEqual([expect.objectContaining({targetId: 'T1-2'})]);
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

	test('starts another browser where the service ended the task’s, as at the end of its lifetime, restoring the last save', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await backend.destroy('browser-1');
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).isOk()).toBe(true);

		expect(backend.running()).toEqual(['browser-2']);
		expect(restored()).toEqual(['cookies session', 'cookies session']);
		expect(browsers()).toEqual([{taskId: 'task-1', controller: 'agent', backendRef: 'browser-2', targetId: 'T2-0'}]);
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
		expect(backend.running()).toEqual(['browser-1']);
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
	});

	test('a tab a click opened, as a sign-in’s popup, is gone on in, and once it closes itself, the tab before it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		act.mockImplementationOnce(async (page, _step, keep) => {
			const popup = remote.popUp(cdp(1), 'https://accounts.example.org/oauth');
			const opened = page
				.context()
				.pages()
				.find((each) => each.url() === popup.url)!;
			(await keep(opened)).unwrap();
			return Ok(`Page after, at ${opened.url()}`);
		});
		expect((await runBrowserClick(run('sub-1', {ref: 12}))).unwrap()).toBe('Page after, at https://accounts.example.org/oauth');
		expect(browsers()).toEqual([expect.objectContaining({taskId: 'task-1', targetId: 'T1-2'})]);
		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://accounts.example.org/oauth (part 1)');

		remote.remoteAt(cdp(1)).tabs = remote.remoteAt(cdp(1)).tabs.filter((tab) => tab.targetId !== 'T1-2');
		expect((await runBrowserRead(run('task-1'))).unwrap()).toBe('Page: https://shop.example.com/ (part 1)');
		expect(browsers()).toEqual([expect.objectContaining({targetId: 'T1-0'})]);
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

describe('handing the tab to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	test('makes the task’s browser the person’s, with why, the task still holding it, and answers with the link to send them', async () => {
		mockEnv.APP_URL = 'https://app.example.com';
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserHandOver(run('task-1', {reason: `  ${REASON} `}))).unwrap();

		expect(answer).toContain('The tab is the person’s now, open on the page it was at.');
		expect(answer).toContain('Send them this link, the profile’s page: https://app.example.com/acme/connections/profile-1, where they see what you asked');
		expect(answer).toContain('Nothing can be done in this task’s tab until it is given back');
		expect(answer).toContain('other tasks go on in theirs meanwhile. Once they say they are done, read the page with browser_read');
		expect([...rows.browsers.values()]).toEqual([expect.objectContaining({controller: 'person', reason: REASON, taskId: 'task-1'})]);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('without an address of the server’s own, tells the agent where in the app the person finds it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrap();
		expect(answer).toContain('Tell them to open “My browser” among their connections in Personal Agent Proxy, where they see what you asked');
		expect(answer).not.toContain('http');
	});

	test('a sub-task hands over the browser of the task above it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserHandOver(run('sub-1', {reason: REASON}))).isOk()).toBe(true);
		expect(browsers()).toEqual([expect.objectContaining({taskId: 'task-1', controller: 'person'})]);
	});

	test('with no tab open, says to open one, and hands nothing over; nor without a reason', async () => {
		expect((await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserHandOver(run('task-1', {reason: ' '}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_hand_over takes reason')});
		expect((await runBrowserHandOver(run('task-2', {reason: REASON}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('This task has no tab open')});
		expect(browsers()).toEqual([expect.objectContaining({taskId: 'task-1', controller: 'agent'})]);
	});

	test('while the person has it, refuses every tool of the task and its sub-tasks, saying who handed it over and why; other tasks go on in theirs', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		const refusal = {
			kind: 'conflict',
			message: `This task’s tab in the profile’s browser was handed by the task “Find the last order” to the person, asking: “${REASON}” Nothing can be done in this task’s tab until it is given back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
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
		expect(rows.saved).toEqual([]);

		expect((await runBrowserOpen(run('task-2', {url: 'https://shop.example.com/'}))).unwrap()).toBe('Page: https://shop.example.com/ (part 1)');
		expect(backend.running()).toEqual(['browser-1', 'browser-2']);
	});

	test('the refusal says nothing of when, which input in the live view moves, and that the person has it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		setBrowser('task-1', {lastUsedAt: new Date(Date.now() - 20 * 60_000)});
		const before = (await runBrowserRead(run('task-1'))).unwrapErr();
		(await rows.module.touchBrowser([...rows.browsers.keys()][0]!)).unwrap();
		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toEqual(before);
		const message = 'message' in before ? before.message : '';
		expect(message).not.toContain('ago');
		expect(message).toContain('was handed by the task “Find the last order” to the person, asking:');
	});

	test('the sweeper leaves a browser handed over for half an hour, then saves what it changed of the sign-ins and closes it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		await sweepIdleBrowsers(new Date(Date.now() + 29 * 60_000));
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 31 * 60_000));
		expect(rows.saved).toHaveLength(1);
		expect(backend.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});
});

describe('closing the task’s tab', () => {
	const renewed = {...SAVED.cookies[0]!, value: 'renewed'};
	const bank = {...SAVED.cookies[0]!, name: 'bank', domain: '.bank.example.org'};

	test('saves what the browser changed of the sign-ins, and closes it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		remote.remoteAt(cdp(1)).cookies = [renewed];

		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('Closed this task’s tab, keeping the sign-ins in the profile.');
		expect(lastSaved()).toEqual({cookies: [renewed], origins: SAVED.origins});
		expect(backend.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('This task had no tab of its own open in this profile’s browser.');
	});

	test('leaves other tasks’ browsers', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));

		expect((await runBrowserClose(run('task-2'))).unwrap()).toBe('Closed this task’s tab, keeping the sign-ins in the profile.');
		expect(backend.running()).toEqual(['browser-1']);
		expect((await runBrowserRead(run('task-1'))).isOk()).toBe(true);
	});

	test('a sub-task leaves the browser of the task above it to that task', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserClose(run('sub-1'))).unwrap()).toBe(
			'This task had no tab of its own open in this profile’s browser. The tab it works in is the task above it’s, left open for that task to close.',
		);
		expect(backend.running()).toEqual(['browser-1']);
		expect(rows.saved).toEqual([]);

		expect((await runBrowserClose(run('task-1'))).unwrap()).toContain('Closed this task’s tab');
		expect(backend.running()).toEqual([]);
	});

	test('keeps a sign-in another browser saved meanwhile, and a later change to one cookie wins', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		remote.remoteAt(cdp(2)).cookies = [...SAVED.cookies, bank];
		(await runBrowserClose(run('task-2'))).unwrap();
		expect(lastSaved().cookies).toEqual([...SAVED.cookies, bank]);

		remote.remoteAt(cdp(1)).cookies = [renewed];
		(await runBrowserClose(run('task-1'))).unwrap();
		expect(lastSaved().cookies).toEqual([renewed, bank]);
	});

	test('a sign-out stays, though a browser that still has the cookie, never having changed it, saves after', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserOpen(run('task-2', {url: 'https://shop.example.com/'}));
		remote.remoteAt(cdp(1)).cookies = [];
		(await runBrowserClose(run('task-1'))).unwrap();
		expect(lastSaved().cookies).toEqual([]);

		(await runBrowserClose(run('task-2'))).unwrap();
		expect(lastSaved().cookies).toEqual([]);
	});

	test('saves the localStorage of the origins pages are open on, item by item, and leaves the others as saved', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://help.shop.example.com/'}));
		const device = {origin: 'https://bank.example.org', localStorage: [{name: 'device', value: 'd-1'}]};
		rows.credentials.set('profile-1', `enc:${JSON.stringify({...SAVED, origins: [...SAVED.origins, device]})}`);
		remote.remoteAt(cdp(1)).tabs[0]!.storage = [{name: 'theme', value: 'dark'}];

		(await runBrowserClose(run('task-1'))).unwrap();
		expect(lastSaved().origins).toEqual([{origin: 'https://help.shop.example.com', localStorage: [{name: 'theme', value: 'dark'}]}, device]);
	});

	test('a save another came just before reads the sign-ins again, and keeps what that one saved', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		remote.remoteAt(cdp(1)).cookies = [renewed];
		rows.meanwhile.swap = async () => rows.credentials.set('profile-1', `enc:${JSON.stringify({...SAVED, cookies: [...SAVED.cookies, bank]})}`);

		(await runBrowserClose(run('task-1'))).unwrap();
		expect(rows.saved).toHaveLength(1);
		expect(lastSaved()).toEqual({cookies: [renewed, bank], origins: SAVED.origins});
	});

	test('a browser its service closed already just loses its row, saving nothing', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await backend.destroy('browser-1');
		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('This task had no tab of its own open in this profile’s browser.');
		expect(rows.saved).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});

	test('the sweeper closes a task’s browser left for 5 minutes, saving, and leaves one used since', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await sweepIdleBrowsers(new Date(Date.now() + 4 * 60_000));
		expect(backend.running()).toEqual(['browser-1']);

		await runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}));
		setBrowser('task-2', {lastUsedAt: new Date(Date.now() + 2 * 60_000)});
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(rows.saved).toHaveLength(1);
		expect(backend.running()).toEqual(['browser-2']);

		await sweepIdleBrowsers(new Date(Date.now() + 8 * 60_000));
		expect(rows.saved).toHaveLength(2);
		expect(backend.running()).toEqual([]);
		expect(rows.browsers.size).toBe(0);
	});

	test('the sweeper leaves a browser used just as it was closing it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		rows.meanwhile.deleteBrowser = async () => setBrowser('task-1', {lastUsedAt: new Date(Date.now() + 60 * 60_000)});
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));

		expect(backend.running()).toEqual(['browser-1']);
		expect((await runBrowserRead(run('task-1'))).isOk()).toBe(true);
	});

	test('the sweeper closes a finished task’s browser at once', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		setBrowser('task-1', {taskId: 'done'});
		await sweepIdleBrowsers();
		expect(backend.running()).toEqual([]);
		expect(rows.saved).toHaveLength(1);
	});

	test('the sweeper just drops the row of a browser a backend this server no longer has made, which it can’t reach', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		setBrowser('task-1', {backendId: 'retired'});
		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));

		expect(rows.browsers.size).toBe(0);
		expect(rows.saved).toEqual([]);
	});
});

describe('calls at once', () => {
	test('two calls of one task opening its first page at once start one browser', async () => {
		const opened = await Promise.all([runBrowserOpen(run('task-1', {url: 'https://bank.example.org/'})), runBrowserOpen(run('task-1', {url: 'https://bank.example.org/help'}))]);

		expect(opened.map((answer) => answer.isOk())).toEqual([true, true]);
		expect(backend.running()).toEqual(['browser-1']);
		expect(browsers()).toEqual([expect.objectContaining({taskId: 'task-1'})]);
	});

	test('two tasks opening their first page at once each start their own', async () => {
		const opened = await Promise.all([runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'})), runBrowserOpen(run('task-2', {url: 'https://bank.example.org/'}))]);

		expect(opened.map((answer) => answer.unwrap())).toEqual(['Page: https://shop.example.com/ (part 1)', 'Page: https://bank.example.org/ (part 1)']);
		expect(backend.running()).toHaveLength(2);
	});
});

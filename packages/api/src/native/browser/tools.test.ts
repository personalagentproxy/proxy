import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import type {BrowserSessionRow} from '@proxy/db/browser-session';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

import type {BlobFile, BlobOwner} from '../../blobs/blobs';
import type {Step} from './act';
import type {Screenshot} from './screenshot';

/**
 * A browser profile's tools on the fake browser backend, with the database's rows kept in memory, the
 * browser Playwright reaches stood in for by one that keeps cookies, and the page itself (page.ts:
 * going somewhere, reading it; act.ts: acting on it) by one that records what it was asked, so the
 * sessions are what is tested: who may use the browser, when one is started, what is saved when it
 * closes, and what each tool asks of the page.
 */

const sessions = new Map<string, BrowserSessionRow>();

mock.module('@proxy/db/browser-session', () => ({
	getBrowserSession: async (connectionId: string) => Ok(sessions.get(connectionId) ?? null),
	createBrowserSession: async (data: Omit<BrowserSessionRow, 'heldByTaskId' | 'heldAt' | 'reason' | 'lastUsedAt' | 'createdAt'> & {heldByTaskId?: string}) => {
		if (sessions.has(data.connectionId)) {
			return Ok(null);
		}
		const row: BrowserSessionRow = {
			...data,
			heldByTaskId: data.heldByTaskId ?? null,
			heldAt: data.heldByTaskId === undefined ? null : new Date(),
			reason: null,
			lastUsedAt: new Date(),
			createdAt: new Date(),
		};
		sessions.set(data.connectionId, row);
		return Ok(row);
	},
	deleteBrowserSession: async (sessionId: string) => {
		const found = [...sessions.values()].find((session) => session.id === sessionId);
		if (found === undefined) {
			return Ok(false);
		}
		sessions.delete(found.connectionId);
		return Ok(true);
	},
	holdBrowserSession: async (sessionId: string, taskId: string, takingOver: string | null) => {
		const found = [...sessions.values()].find((session) => session.id === sessionId);
		if (found === undefined || found.controller !== 'agent' || found.heldByTaskId !== takingOver) {
			return Ok(false);
		}
		sessions.set(found.connectionId, {...found, heldByTaskId: taskId, heldAt: new Date(), lastUsedAt: new Date()});
		return Ok(true);
	},
	handOverBrowserSession: async (sessionId: string, taskId: string, reason: string) => {
		const found = [...sessions.values()].find((session) => session.id === sessionId);
		if (found === undefined || found.controller !== 'agent' || found.heldByTaskId !== taskId) {
			return Ok(false);
		}
		sessions.set(found.connectionId, {...found, controller: 'person', reason, lastUsedAt: new Date()});
		return Ok(true);
	},
	handBackBrowserSession: async () => Ok(false),
	touchBrowserSession: async (sessionId: string) => {
		const found = [...sessions.values()].find((session) => session.id === sessionId);
		if (found !== undefined) {
			sessions.set(found.connectionId, {...found, lastUsedAt: new Date()});
		}
		return Ok(undefined);
	},
	listIdleBrowserSessions: async (controller: string, before: Date) => Ok([...sessions.values()].filter((session) => session.controller === controller && session.lastUsedAt < before)),
}));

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
	shares: [],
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

// The remote browser: the cookies it has, what was restored into it, which browsers were reached,
// and how often its page was brought to the front.
const browser = {cookies: [] as Array<Record<string, unknown>>, restored: [] as string[], connectedTo: [] as string[], broughtToFront: 0};

const context = {
	pages: () => [{url: () => 'https://shop.example.com/account', evaluate: async () => [], bringToFront: async () => void (browser.broughtToFront += 1)}],
	addCookies: async (cookies: Array<{name: string}>) => {
		browser.restored.push(...cookies.map((cookie) => cookie.name));
		browser.cookies = cookies;
	},
	cookies: async () => browser.cookies,
	newPage: async () => ({route: async () => undefined, goto: async () => undefined, evaluate: async () => undefined, close: async () => undefined}),
};

mock.module('playwright-core', () => ({
	chromium: {
		connectOverCDP: async (cdpUrl: string) => {
			browser.connectedTo.push(cdpUrl);
			return {contexts: () => [context], close: async () => undefined};
		},
	},
}));

// The page: where it was taken, and what reading it answers.
const realPage = await import('./page');
const goTo = mock(async (_context: unknown, _asked: string): Promise<Result<void, ApiError>> => Ok(undefined));
const readPage = mock(async (_context: unknown, part: number): Promise<Result<string, ApiError>> => Ok(`Page: Account (part ${part})`));

mock.module('./page', () => ({...realPage, goTo, readPage}));

// Acting on the page (act.ts): the step it was asked for, and the page after.
const act = mock(async (_context: unknown, _step: Step): Promise<Result<string, ApiError>> => Ok('Page: after'));

mock.module('./act', () => ({act}));

// Picturing the page (screenshot.ts): the picture it answers with.
const screenshotPage = mock(async (_context: unknown, _whole: boolean): Promise<Result<Screenshot, ApiError>> =>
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

function run(taskId: string, params: Record<string, unknown> = {}) {
	return {caller: {agent: signedIn, via: 'mcp' as const, taskId}, connection: {...profile}, params};
}

beforeEach(() => {
	mock.clearAllMocks();
	sessions.clear();
	backend = fakeBrowserBackend();
	profile.credential = `enc:${JSON.stringify(SAVED)}`;
	profile.name = 'Shopping';
	browser.cookies = [];
	browser.restored = [];
	browser.connectedTo = [];
	browser.broughtToFront = 0;
	stored.length = 0;
	delete mockEnv.APP_URL;
});

describe('opening a page', () => {
	test('starts a browser for the task, the sign-ins restored into it, and answers with the page asked for', async () => {
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}))).unwrap()).toBe('Page: Account (part 1)');

		expect(backend.running()).toEqual(['browser-1']);
		expect(sessions.get('profile-1')).toMatchObject({controller: 'agent', heldByTaskId: 'task-1', backendRef: 'browser-1'});
		expect(browser.restored).toEqual(['session']);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://shop.example.com/account']);
		expect(readPage.mock.calls.map(([, part]) => part)).toEqual([1]);
	});

	test('starts a profile never used empty, signed in nowhere', async () => {
		profile.credential = null;
		expect((await runBrowserOpen(run('task-1', {url: 'example.org'}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-1']);
		expect(browser.restored).toEqual([]);
	});

	test('without an address, starts no browser, which would be at no page; with one open, answers with its page again', async () => {
		expect((await runBrowserOpen(run('task-1'))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('give url, the whole address of the page to open')});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}));
		expect((await runBrowserOpen(run('task-1'))).unwrap()).toBe('Page: Account (part 1)');
		expect(goTo).toHaveBeenCalledTimes(1);
	});

	test('a path starts no browser, there being no page to go on from; in one open, it goes on from its page', async () => {
		expect((await runBrowserOpen(run('task-1', {url: '/orders'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('No browser is open in this profile')});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/account'}));
		expect((await runBrowserOpen(run('task-1', {url: '/orders'}))).isOk()).toBe(true);
		expect(goTo.mock.calls.map(([, asked]) => asked)).toEqual(['https://shop.example.com/account', '/orders']);
	});

	test('goes on in the browser the task, or a sub-task of it, has open, restoring nothing again', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const used = sessions.get('profile-1')!.lastUsedAt;
		await Bun.sleep(5);
		expect((await runBrowserOpen(run('sub-1', {url: '/orders'}))).isOk()).toBe(true);

		expect(backend.running()).toEqual(['browser-1']);
		expect(browser.restored).toEqual(['session']);
		expect(sessions.get('profile-1')!.heldByTaskId).toBe('task-1');
		expect(sessions.get('profile-1')!.lastUsedAt > used).toBe(true);
	});

	test('refuses another task while the one holding it is under way, naming it; takes it over once that one is done', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserOpen(run('task-2', {url: 'https://shop.example.com/'}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: 'This profile’s browser is in use by the task “Find the last order”. Come back once that task is done, or it closes its browser.',
		});
		expect(goTo).toHaveBeenCalledTimes(1);

		sessions.set('profile-1', {...sessions.get('profile-1')!, heldByTaskId: 'done'});
		expect((await runBrowserOpen(run('task-2', {url: 'https://shop.example.com/'}))).isOk()).toBe(true);
		expect(sessions.get('profile-1')!.heldByTaskId).toBe('task-2');
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('refuses every tool while the person has the browser they opened, saying so', async () => {
		sessions.set('profile-1', {
			id: 's-1',
			orgId: 'org-1',
			connectionId: 'profile-1',
			backendId: 'fake',
			backendRef: (await backend.create({tenant: 'org-1', sessionId: 's-1'})).unwrap(),
			heldByTaskId: null,
			heldAt: null,
			controller: 'person',
			reason: null,
			lastUsedAt: new Date(),
			createdAt: new Date(),
		});
		const refusal = {kind: 'conflict', message: 'The person is using this profile’s browser just now, signing in to a site in it, so it can’t be used. Try again in a few minutes.'};

		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClose(run('task-1'))).unwrapErr()).toMatchObject(refusal);
		expect(sessions.get('profile-1')!.controller).toBe('person');
		expect(goTo).not.toHaveBeenCalled();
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

	test('starts another where the service closed the one the task had', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await backend.destroy('browser-1');
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).isOk()).toBe(true);
		expect(backend.running()).toEqual(['browser-2']);
		expect(browser.restored).toEqual(['session', 'session']);
	});

	test('a page that won’t open is the agent’s to read', async () => {
		goTo.mockResolvedValueOnce(realPage.addressOf('/orders', 'about:blank').map(() => undefined));
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
		expect(readPage).not.toHaveBeenCalled();
	});
});

describe('reading the page again', () => {
	test('reads the part asked for of the page the task’s browser is at', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserRead(run('task-1', {part: 2}))).unwrap()).toBe('Page: Account (part 2)');
		expect((await runBrowserRead(run('task-1', {part: 0}))).unwrapErr()).toMatchObject({kind: 'validation_error'});
	});

	test('with no browser open, says to open one, and starts none', async () => {
		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: expect.stringContaining('No browser is open in this profile: open a page with browser_open first.'),
		});
		expect(backend.running()).toEqual([]);
	});

	test('refuses another task’s browser', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserRead(run('task-2'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('“Find the last order”')});
	});
});

describe('taking a screenshot', () => {
	test('makes a blob of the agent’s of a picture of the page the task’s browser is at, named for its host and when', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserScreenshot(run('task-1'))).unwrap();

		expect(answer.split('\n')).toEqual([
			'Took a screenshot of the page as the browser’s window shows it: “Your orders”, https://shop.example.com/orders.',
			'Blob: blob-1',
			expect.stringMatching(/^Name: shop\.example\.com \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.png$/),
			'Size: 4 B',
		]);
		expect(stored).toEqual([{owner: {orgId: 'org-1', agentId: 'agent-1'}, file: {name: expect.stringMatching(/\.png$/), type: 'image/png'}, bytes: [137, 80, 78, 71]}]);
		expect(screenshotPage.mock.calls.map(([, whole]) => whole)).toEqual([false]);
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

	test('with no browser open, says to open one, and starts none; refuses another task’s browser', async () => {
		expect((await runBrowserScreenshot(run('task-1'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('No browser is open in this profile')});
		expect(backend.running()).toEqual([]);

		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserScreenshot(run('task-2'))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('“Find the last order”')});
		expect(screenshotPage).not.toHaveBeenCalled();
		expect(stored).toEqual([]);
	});
});

describe('acting on the page', () => {
	test('clicks, types and chooses on the page the task’s browser is at, by ref, answering with the page after', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserClick(run('task-1', {ref: 12}))).unwrap()).toBe('Page: after');
		expect((await runBrowserType(run('task-1', {ref: '14', text: 'blue socks', submit: true}))).isOk()).toBe(true);
		expect((await runBrowserType(run('task-1', {ref: 14, text: ''}))).isOk()).toBe(true);
		expect((await runBrowserSelect(run('task-1', {ref: 15, option: 'Large'}))).isOk()).toBe(true);

		expect(act.mock.calls.map(([, step]) => step)).toEqual([
			{kind: 'click', ref: 12},
			{kind: 'type', ref: 14, text: 'blue socks', submit: true},
			{kind: 'type', ref: 14, text: '', submit: false},
			{kind: 'select', ref: 15, option: 'Large'},
		]);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('with no browser open, says to open one, and starts none', async () => {
		expect((await runBrowserClick(run('task-1', {ref: 12}))).unwrapErr()).toMatchObject({
			kind: 'conflict',
			message: expect.stringContaining('No browser is open in this profile: open a page with browser_open first.'),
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

	test('refuses another task’s browser', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserClick(run('task-2', {ref: 12}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('“Find the last order”')});
		expect(act).not.toHaveBeenCalled();
	});
});

describe('handing the browser to the person', () => {
	const REASON = 'The cart holds 2 items, $34.10 in all: place the order.';

	test('makes the task’s browser the person’s, with why, the task still holding it, its page at the front, and answers with the link to send them', async () => {
		mockEnv.APP_URL = 'https://app.example.com';
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserHandOver(run('task-1', {reason: `  ${REASON} `}))).unwrap();

		expect(answer).toContain('The browser is the person’s now, open on the page it was at.');
		expect(answer).toContain('Send them this link: https://app.example.com/acme/connections/profile-1, where they see what you asked');
		expect(answer).toContain('Once they say they are done, read the page with browser_read');
		expect(sessions.get('profile-1')).toMatchObject({controller: 'person', reason: REASON, heldByTaskId: 'task-1'});
		expect(browser.broughtToFront).toBe(1);
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('without an address of the server’s own, tells the agent where in the app the person finds it, by the profile’s name', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const answer = (await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrap();
		expect(answer).toContain('Tell them to open “Shopping” among their connections in Personal Agent Proxy, where they see what you asked');
		expect(answer).not.toContain('http');

		sessions.set('profile-1', {...sessions.get('profile-1')!, controller: 'agent', reason: null});
		profile.name = null;
		expect((await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrap()).toContain('Tell them to open “My browser” among their connections');
	});

	test('a sub-task hands over the browser the task above it holds, which keeps holding it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserHandOver(run('sub-1', {reason: REASON}))).isOk()).toBe(true);
		expect(sessions.get('profile-1')).toMatchObject({controller: 'person', heldByTaskId: 'task-1'});
	});

	test('with no browser open, says to open one, and hands nothing over', async () => {
		expect((await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('No browser is open in this profile')});
		expect(sessions.size).toBe(0);
	});

	test('refuses a hand-over without a reason, or of another task’s browser', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserHandOver(run('task-1', {reason: ' '}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('browser_hand_over takes reason')});
		expect((await runBrowserHandOver(run('task-2', {reason: REASON}))).unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('“Find the last order”')});
		expect(sessions.get('profile-1')!.controller).toBe('agent');
	});

	test('while the person has it, refuses every tool, for any task, saying who handed it over, when and why, and to wait', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		sessions.set('profile-1', {...sessions.get('profile-1')!, lastUsedAt: new Date(Date.now() - 3 * 60_000 - 5_000)});
		const refusal = {
			kind: 'conflict',
			message: `The person has this profile’s browser: it was handed to them by the task “Find the last order” 3 minutes ago, asking: “${REASON}” Nothing can be done in it until they give it back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
		};

		expect((await runBrowserRead(run('task-1'))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserOpen(run('task-1', {url: '/cart'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/cart'}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClick(run('task-1', {ref: 12}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserClose(run('task-1'))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserHandOver(run('task-1', {reason: REASON}))).unwrapErr()).toMatchObject(refusal);
		expect((await runBrowserRead(run('task-2'))).unwrapErr()).toMatchObject(refusal);
		expect(goTo).toHaveBeenCalledTimes(1);
		expect(act).not.toHaveBeenCalled();
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(backend.running()).toEqual(['browser-1']);
	});

	test('the sweeper leaves a handed-over browser for half an hour, then saves what it holds and closes it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await runBrowserHandOver(run('task-1', {reason: REASON}));
		await sweepIdleBrowsers(new Date(Date.now() + 29 * 60_000));
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 31 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});
});

describe('closing the browser', () => {
	test('saves what it holds, keeping what was saved of origins no page is open on, then closes it', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		const renewed = [{...SAVED.cookies[0]!, value: 'renewed'}];
		browser.cookies = renewed;

		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('Closed the browser, keeping its sign-ins in the profile.');
		expect(updateConnectionCredential).toHaveBeenCalledWith({
			connectionId: 'profile-1',
			credential: `enc:${JSON.stringify({cookies: renewed, origins: [{origin: 'https://shop.example.com', localStorage: []}, ...SAVED.origins]})}`,
		});
		expect(backend.running()).toEqual([]);
		expect(sessions.size).toBe(0);
		expect((await runBrowserClose(run('task-1'))).unwrap()).toBe('No browser was open in this profile.');
	});

	test('refuses closing another task’s browser, which stays open', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		expect((await runBrowserClose(run('task-2'))).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect(backend.running()).toEqual(['browser-1']);
		expect(updateConnectionCredential).not.toHaveBeenCalled();
	});

	test('a browser its service closed already just loses its row', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await backend.destroy('browser-1');
		expect((await runBrowserClose(run('task-1'))).isOk()).toBe(true);
		expect(updateConnectionCredential).not.toHaveBeenCalled();
		expect(sessions.size).toBe(0);
	});

	test('the sweeper saves and closes an agent’s browser left for 5 minutes, and leaves a newer one and a person’s', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await sweepIdleBrowsers(new Date(Date.now() + 4 * 60_000));
		expect(backend.running()).toEqual(['browser-1']);

		await sweepIdleBrowsers(new Date(Date.now() + 6 * 60_000));
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend.running()).toEqual([]);
		expect(sessions.size).toBe(0);
	});

	test('moving the profile closes an agent’s browser, saving what it holds first', async () => {
		await runBrowserOpen(run('task-1', {url: 'https://shop.example.com/'}));
		await closeBeforeMove({...profile});
		expect(updateConnectionCredential).toHaveBeenCalledTimes(1);
		expect(backend.running()).toEqual([]);
	});
});

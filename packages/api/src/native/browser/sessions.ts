import {randomBytes} from 'node:crypto';

import type {BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';
import {taskEndedAt} from '@proxy/utils/tasks';
import type {BrowserBackend} from '@proxy/backends/browser/backend';
import {
	createBrowser,
	deleteBrowser,
	getBrowser,
	getProfileCredential,
	getTaskBrowser,
	handBackBrowser,
	handOverBrowser,
	listBrowsers,
	setBrowserSynced,
	setBrowserTab,
	swapProfileCredential,
	touchBrowser,
	withBrowserLock,
	type BrowserSessionRow,
	type DeleteIf,
	type LeftSince,
	type NewBrowserSession,
} from '@proxy/db/browser-session';
import {getHoldingTask} from '@proxy/db/task';
import {getUserScreen} from '@proxy/db/user';
import type {BrowserTabView, BrowserView} from '@proxy/contracts/connections';

import {browserBackend} from '../../backends/backends';
import type {StoredConnectionRow} from '../../connections/managed';
import {log, serializeError} from '../../observability/log';
import {bounded, inBrowser, unreachable} from './cdp';
import {decryptSnapshot, encryptSnapshot, mergeSignIns, NO_SIGN_INS, rebase, restoreSnapshot, takeSnapshot, type Snapshot} from './snapshot';
import {currentTab, openTab, targetIdOf} from './targets';

/**
 * A browser profile's browsers (schema.prisma BrowserSession), one each: a task's, opened by its
 * first call, which its sub-tasks work in too while it is under way, and the person's, opened to
 * sign in to sites through its live view. Each starts with the profile's sign-ins as last saved
 * restored into it, and saves what it changed of them back as it is given back or closes
 * (snapshot.ts), so the next to start has them; one already running goes on with its own. An agent
 * hands its browser over for a step only a person can do, the task's tools refused until the person
 * gives it back. No browser is shared, so none waits for another; only starting a task's takes a
 * lock, so calls of one task at once start one. Every call reaches its browser anew, so either api
 * instance serves it.
 */

const NOT_SET_UP = 'Browser profiles are not set up on this server: there is no browser backend.';
const TAB_CLOSED = 'The tab was closed.';
const AGENTS_AGAIN = 'The agent has the tab again.';

// How far up a task's parents are followed for a browser to work in.
const MAX_DEPTH = 8;
// How often a save reads the profile's sign-ins again where another browser saved just before it.
const SAVE_TRIES = 5;

async function requireBackend(): Promise<Result<BrowserBackend, ApiError>> {
	const backend = await browserBackend();
	return backend === null ? Err(ApiErr.unavailable(NOT_SET_UP)) : Ok(backend);
}

// Where the browser is reached; null where it is gone, as its backend ends each at the end of its
// lifetime (an hour), or where this server's backend didn't make it: its row goes, and the task's
// next call starts another, the sign-ins last saved restored into it.
function reach(browser: BrowserSessionRow): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => {
		const backend = await browserBackend();
		const reached = backend?.id === browser.backendId ? await backend.reach(browser.backendRef) : Err(ApiErr.notFound('browser', browser.backendRef));
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowser(browser.id, {kind: 'any'}));
			return null;
		}
		return $(reached).cdpUrl;
	});
}

// The sign-ins in `stored`, a credential or what a browser last agreed on with its profile; none
// for none, or for one that can't be read any more, as under another encryption key, which the
// next save replaces.
function readSignIns(connectionId: string, stored: string | null): Snapshot | null {
	if (stored === null) {
		return null;
	}
	const snapshot = decryptSnapshot(stored);
	if (snapshot.isErr()) {
		log.warn('A browser profile’s sign-ins could not be read; they are taken as none', {connectionId, kind: snapshot.error.kind});
		return null;
	}
	return snapshot.value;
}

/** A browser just started: the tab it browses in, and the sign-ins it and the profile agree on. */
type Opened = Pick<NewBrowserSession, 'targetId' | 'synced'>;

// The sign-ins kept restored into a browser just started, and the tab it opened with.
async function openWith(context: BrowserContext, kept: Snapshot | null): Promise<Result<Opened, ApiError>> {
	if (kept !== null) {
		await restoreSnapshot(context, kept);
	}
	const [first] = context.pages();
	const tab = first === undefined ? await openTab(context) : (await targetIdOf(context, first)).map((targetId) => ({page: first, targetId}));
	if (tab.isErr()) {
		return tab;
	}
	// The cookies as the browser has them, which may differ in form from what was restored.
	const agreed = {cookies: await bounded(context.cookies()), origins: kept?.origins ?? []};
	return encryptSnapshot(agreed).map((synced) => ({targetId: tab.value.targetId, synced}));
}

/** A browser started, and where it is reached. */
type Running = {browser: BrowserSessionRow; cdpUrl: string};

// A new browser, `whose` says, at the screen of the person whose profile it is where it is known,
// with the sign-ins kept so far restored into it; one not recorded or restored is not left behind.
function startBrowser(connection: StoredConnectionRow, whose: Pick<NewBrowserSession, 'taskId' | 'controller'>): Promise<Result<Running, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackend());
		const id = randomBytes(10).toString('hex');
		const screen = $(await getUserScreen(connection.ownerUserId));
		const backendRef = $(await backend.create({tenant: connection.orgId, sessionId: id, ...(screen === null ? {} : {screen})}));
		const started = await Do<Running, ApiError>(async ($$) => {
			const {cdpUrl} = $$(await backend.reach(backendRef));
			const kept = readSignIns(connection.id, $$(await getProfileCredential(connection.id)));
			const opened = $$(await inBrowser(cdpUrl, (context) => openWith(context, kept)));
			const browser = $$(await createBrowser({id, orgId: connection.orgId, connectionId: connection.id, ...whose, backendId: backend.id, backendRef, ...opened}));
			return {browser, cdpUrl};
		});
		if (started.isErr()) {
			await backend.destroy(backendRef);
		}
		return $(started);
	});
}

// What the browser changed of the profile's sign-ins saved into them, read again and merged again
// where another browser saved just before.
function saveSignIns(browser: BrowserSessionRow, context: BrowserContext): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const taken = await Result.wrapAsync(() => takeSnapshot(context));
		const now = $(taken.mapErr(unreachable));
		const base = readSignIns(browser.connectionId, browser.synced) ?? NO_SIGN_INS;
		for (let tried = 0; tried < SAVE_TRIES; tried++) {
			const credential = $(await getProfileCredential(browser.connectionId));
			const merged = mergeSignIns(readSignIns(browser.connectionId, credential) ?? NO_SIGN_INS, base, now);
			if ($(await swapProfileCredential(browser.connectionId, credential, $(encryptSnapshot(merged))))) {
				$(await setBrowserSynced(browser.id, $(encryptSnapshot(rebase(base, now)))));
				return;
			}
		}
		return $(Err(ApiErr.conflict('The profile’s sign-ins were being saved by other browsers just now. Try again.')));
	});
}

// Closes the browser for good where `only` says, with `save`, what it changed of the sign-ins saved
// first; whether it did. One whose row is gone meanwhile, as another closed it, is left alone; one
// that won't close is closed by its backend at the end of its lifetime.
function closeBrowser(browser: BrowserSessionRow, only: DeleteIf, save: boolean): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		if (save) {
			const cdpUrl = $(await reach(browser));
			if (cdpUrl === null) {
				return false;
			}
			$(await inBrowser(cdpUrl, (context) => saveSignIns(browser, context)));
		}
		if (!$(await deleteBrowser(browser.id, only))) {
			return false;
		}
		const backend = await browserBackend();
		const closed = backend?.id === browser.backendId ? await backend.destroy(browser.backendRef) : Ok(undefined);
		if (closed.isErr() && closed.error.kind !== 'not_found') {
			log.warn('A browser could not be closed', {browserId: browser.id, ...serializeError(closed.error)});
		}
		return true;
	});
}

// Why the person doesn't drive the browser: closed, or an agent's; null where they do, their own or one handed over.
function notPersons(browser: BrowserSessionRow | null): string | null {
	if (browser === null) {
		return TAB_CLOSED;
	}
	return browser.controller === 'person' ? null : AGENTS_AGAIN;
}

// The browser of the profile the person drives, their own or one handed over.
function personsBrowser(connectionId: string, browserId: string): Promise<Result<BrowserSessionRow, ApiError>> {
	return Do(async ($) => {
		const browser = $(await getBrowser(connectionId, browserId));
		const why = notPersons(browser);
		if (browser === null || why !== null) {
			return $(Err(ApiErr.conflict(why ?? TAB_CLOSED)));
		}
		return browser;
	});
}

// Where the browser is, as the person is shown it in the list: its tab's page and title.
function whereIs(browser: BrowserSessionRow): Promise<Result<{url: string; title: string} | null, ApiError>> {
	return Do(async ($) => {
		const cdpUrl = $(await reach(browser));
		if (cdpUrl === null) {
			return null;
		}
		const read = await inBrowser(cdpUrl, async (context) => {
			const tab = await currentTab(context, browser.targetId);
			return Ok(tab === null ? {url: '', title: ''} : {url: tab.page.url(), title: await bounded(tab.page.title())});
		});
		return read.unwrapOr({url: '', title: ''});
	});
}

/** The profile's browsers as the person is shown them, each a tab of the profile, the first opened first. */
export function browserView(connection: StoredConnectionRow): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const browsers = $(await listBrowsers(connection.id));
		const read = await Promise.all(browsers.map(async (browser) => ({browser, at: await whereIs(browser)})));
		const tabs: BrowserTabView[] = [];
		for (const {browser, at} of read) {
			const where = $(at);
			if (where === null) {
				continue;
			}
			const task = browser.taskId === null ? null : $(await getHoldingTask(connection.orgId, browser.taskId));
			tabs.push({id: browser.id, controller: browser.controller, task: task?.title ?? null, reason: browser.reason, ...where});
		}
		return {tabs};
	});
}

/** A browser of the person's own, on a blank page, to sign in to sites in through its live view. */
export function openTabForPerson(connection: StoredConnectionRow): Promise<Result<{id: string}, ApiError>> {
	return Do(async ($) => ({id: $(await startBrowser(connection, {taskId: null, controller: 'person'})).browser.id}));
}

/** The browser of the profile the person drives, and where it is reached, for its live view; conflict where they don't, or it is closed. */
export function reachPersonsTab(connectionId: string, browserId: string): Promise<Result<Running, ApiError>> {
	return Do(async ($) => {
		const browser = $(await personsBrowser(connectionId, browserId));
		return {browser, cdpUrl: $(requirePresent($(await reach(browser)), ApiErr.conflict(TAB_CLOSED)))};
	});
}

/** Why the person no longer drives the browser, closed or an agent's again; null while they do. */
export function noLongerPersons(connectionId: string, browserId: string): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => notPersons($(await getBrowser(connectionId, browserId))));
}

/**
 * The person done with a browser they drive: what it changed of the sign-ins saved, as they may
 * have signed in; then, `giveBack`, one handed over is the agent's again as they left it, and any
 * other is closed. Given back and closed at once, as from two windows, it is one or the other.
 */
export function finishPersonsTab(connection: StoredConnectionRow, browserId: string, giveBack: boolean): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const browser = $(await personsBrowser(connection.id, browserId));
		const done = !giveBack || browser.taskId === null ? $(await closeBrowser(browser, {kind: 'person'}, true)) : $(await saveAndHandBack(browser));
		if (!done) {
			return $(Err(ApiErr.conflict(notPersons($(await getBrowser(connection.id, browserId))) ?? TAB_CLOSED)));
		}
	});
}

function saveAndHandBack(browser: BrowserSessionRow): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const cdpUrl = $(await reach(browser));
		if (cdpUrl === null) {
			return false;
		}
		$(await inBrowser(cdpUrl, (context) => saveSignIns(browser, context)));
		return $(await handBackBrowser(browser.id));
	});
}

/** The profile's browsers closed, every one, saving nothing: the connection deleted. */
export function closeBrowsers(connectionId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		for (const browser of $(await listBrowsers(connectionId))) {
			$(await closeBrowser(browser, {kind: 'any'}, false));
		}
	});
}

/** Closes the browser where it is still left as `since` says, saving what it changed of the sign-ins first. */
export function sweepBrowser(browser: BrowserSessionRow, since: LeftSince): Promise<Result<boolean, ApiError>> {
	return closeBrowser(browser, {kind: 'left', since}, true);
}

// The refusal of a task's tools while its browser is handed over, naming the task and why, so the
// agent waits for the person.
function handedOverError(connection: StoredConnectionRow, browser: BrowserSessionRow): Promise<Result<ApiError, ApiError>> {
	return Do(async ($) => {
		const task = browser.taskId === null ? null : $(await getHoldingTask(connection.orgId, browser.taskId));
		const by = task === null ? '' : ` by the task “${task.title}”`;
		const reason = browser.reason ?? '';
		// The reason is the agent's own words: a sentence of its own, ended where it isn't.
		const ended = /[.!?]$/.test(reason) ? reason : `${reason}.`;
		return ApiErr.conflict(
			`This task’s tab in the profile’s browser was handed${by} to the person, asking: “${ended}” Nothing can be done in this task’s tab until it is given back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
		);
	});
}

// The browser the task works in: its own, else that of the nearest task above it still under way
// that has one; null where none has.
function tasksBrowser(connection: StoredConnectionRow, taskId: string): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return Do(async ($) => {
		const own = $(await getTaskBrowser(connection.id, taskId));
		if (own !== null) {
			return own;
		}
		let parentId = $(await getHoldingTask(connection.orgId, taskId))?.parentId ?? null;
		for (let depth = 0; parentId !== null && depth < MAX_DEPTH; depth++) {
			const parent = $(await getHoldingTask(connection.orgId, parentId));
			if (parent === null || taskEndedAt(parent, new Date()) !== null) {
				return null;
			}
			const found = $(await getTaskBrowser(connection.id, parent.id));
			if (found !== null) {
				return found;
			}
			parentId = parent.parentId;
		}
		return null;
	});
}

// The browser running, where it is the agent's; refused where it is handed over; null where it is gone.
function runningAsAgents(connection: StoredConnectionRow, browser: BrowserSessionRow | null): Promise<Result<Running | null, ApiError>> {
	return Do(async ($) => {
		if (browser === null) {
			return null;
		}
		if (browser.controller === 'person') {
			return $(Err($(await handedOverError(connection, browser))));
		}
		const cdpUrl = $(await reach(browser));
		return cdpUrl === null ? null : {browser, cdpUrl};
	});
}

// The browser the task works in, running; one started for it where it has none and `opening`,
// holding the task's lock, so calls of the task at once start one; null where it has none otherwise.
function runningFor(connection: StoredConnectionRow, taskId: string, opening: boolean): Promise<Result<Running | null, ApiError>> {
	return Do(async ($) => {
		const running = $(await runningAsAgents(connection, $(await tasksBrowser(connection, taskId))));
		if (running !== null || !opening) {
			return running;
		}
		return $(
			await withBrowserLock(`${connection.id}/${taskId}`, () =>
				Do(async ($$) => {
					// One a call of the task's started just before.
					const started = $$(await runningAsAgents(connection, $$(await getTaskBrowser(connection.id, taskId))));
					return started ?? $$(await startBrowser(connection, {taskId, controller: 'agent'}));
				}),
			),
		);
	});
}

/** A task's tab: its browser's row, and its page as Playwright drives it. */
export type TaskTab = {browser: BrowserSessionRow; page: Page};

/**
 * What `use` came to in the tab of the browser the task works in: the browser started where it has
 * none and `opening`, and a tab opened where the browser has none left; null where it has neither
 * otherwise. Refused while the browser is handed over.
 */
export function inTasksTab<T>(connection: StoredConnectionRow, taskId: string, opening: boolean, use: (tab: TaskTab) => Promise<Result<T, ApiError>>): Promise<Result<T | null, ApiError>> {
	return Do(async ($) => {
		const running = $(await runningFor(connection, taskId, opening));
		if (running === null) {
			return null;
		}
		const {browser, cdpUrl} = running;
		return $(
			await inBrowser(cdpUrl, (context) =>
				Do(async ($$) => {
					const current = await currentTab(context, browser.targetId);
					const tab = current ?? (opening ? $$(await openTab(context)) : null);
					if (tab === null) {
						return null;
					}
					if (tab.targetId !== browser.targetId) {
						$$(await setBrowserTab(browser.id, tab.targetId));
					}
					$$(await touchBrowser(browser.id));
					return $$(await use({browser, page: tab.page}));
				}),
			),
		);
	});
}

/** Makes the tab a step in the browser opened, as a sign-in's popup, the one the task browses in. */
export function followTab(browser: BrowserSessionRow, page: Page): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await setBrowserTab(browser.id, $(await targetIdOf(page.context(), page))));
	});
}

/** Hands the task's browser over, with why, to the person; the task keeps it. */
export function handOverTab(browser: BrowserSessionRow, reason: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const taskId = browser.taskId;
		const handed = taskId !== null && $(await handOverBrowser(browser.id, taskId, reason));
		if (!handed) {
			return $(Err(ApiErr.conflict('This task’s tab was closed or handed over meanwhile, so nothing was handed over. Open the page again with browser_open.')));
		}
	});
}

/**
 * Closes the task's own browser, saving what it changed of the sign-ins first; whether it had one,
 * and whether it works in one of a task above it, left to that task.
 */
export function closeForTask(connection: StoredConnectionRow, taskId: string): Promise<Result<{closed: boolean; ofTaskAbove: boolean}, ApiError>> {
	return Do(async ($) => {
		const browser = $(await tasksBrowser(connection, taskId));
		if (browser === null) {
			return {closed: false, ofTaskAbove: false};
		}
		if (browser.controller === 'person') {
			return $(Err($(await handedOverError(connection, browser))));
		}
		if (browser.taskId !== taskId) {
			return {closed: false, ofTaskAbove: true};
		}
		return {closed: $(await closeBrowser(browser, {kind: 'any'}, true)), ofTaskAbove: false};
	});
}

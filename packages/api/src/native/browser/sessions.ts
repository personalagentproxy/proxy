import {randomBytes} from 'node:crypto';

import type {BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do} from '@proxy/utils';
import type {BrowserBackend} from '@proxy/backends/browser/backend';
import {
	createBrowser,
	deleteBrowser,
	getBrowser,
	getBrowseFromComputer,
	getProfileCredential,
	handBackBrowser,
	handOverBrowser,
	isRunning,
	listAgentsBrowsers,
	listBrowsers,
	setBrowserSynced,
	setBrowserTab,
	setBrowserUnread,
	sleepBrowser,
	swapProfileCredential,
	takeBrowser,
	touchBrowser,
	wakeBrowser,
	withBrowserLock,
	type BrowserSessionRow,
	type DeleteIf,
	type HandedBack,
	type EgressDevice,
	type NewBrowserSession,
	type RunningBrowser,
	type RunningBrowserRow,
	type TabAt,
} from '@proxy/db/browser-session';
import {getHoldingTask} from '@proxy/db/task';
import type {BrowserTabView, BrowserView} from '@proxy/contracts/connections';

import {browserBackend} from '../../backends/backends';
import type {StoredConnectionRow} from '../../connections/managed';
import {log, serializeError} from '../../observability/log';
import {egressView} from './egress';
import {bounded, inBrowser, unreachable} from './cdp';
import {goTo} from './page';
import {decryptSnapshot, encryptSnapshot, mergeSignIns, NO_SIGN_INS, rebase, restoreSnapshot, takeSnapshot, type Snapshot} from './snapshot';
import {currentTab, openTab, targetIdOf, type Tab} from './targets';
import type {Shown} from './live-view';
import {asked, callersThread, tellWaiting, waitOnTab, type TabEnd, type TabUser} from './waiting';

/**
 * A browser profile's tabs (schema.prisma BrowserSession), each in a browser of its own: an agent's,
 * which it opens with `browser_open` and drives by the tab's id, and the person's, opened to sign in
 * to sites through its live view. Nothing of a tab's life follows a task's: the task it was opened
 * for is only shown with it. Each browser starts with the profile's sign-ins as last saved restored
 * into it, and saves what it changed of them back as it is given back, put to sleep or closed
 * (snapshot.ts), so the next to start has them; one already running goes on with its own. Left
 * unused, a tab is put to sleep: its browser closed, its row kept with the page it was at; its next
 * use, an agent's step or the person opening it, opens a browser for it again there, signed in. An
 * agent hands its tab over for a step only a person can do, and the person may take any of an
 * agent's tabs at once; either way its tools on it are refused until the person gives it back, and
 * the built-in agent's thread waiting on it is told as they do (waiting.ts). The person may watch
 * any tab through its live view, an agent's while it runs; an agent's asleep is not opened again
 * for it. No browser is shared, so none waits for another; only opening an asleep tab's
 * again takes a lock, so uses of it at once open one. Every call reaches its browser anew, so either
 * api instance serves it.
 */

const NOT_SET_UP = 'Browser profiles are not set up on this server: there is no browser backend.';
const TAB_CLOSED = 'The tab was closed.';
const AGENTS_AGAIN = 'The agent has the tab again.';
const YOURS_ALREADY = 'The tab is yours already.';
const NOTHING_TO_SKIP = 'The tab is your own, so there is no step of an agent’s in it to skip.';
const TAB_ASLEEP = 'The tab was put to sleep, left unused for 5 minutes. Open it again to go on from the page it was at.';

// How often a save reads the profile's sign-ins again where another browser saved just before it.
const SAVE_TRIES = 5;

async function requireBackend(): Promise<Result<BrowserBackend, ApiError>> {
	const backend = await browserBackend();
	return backend === null ? Err(ApiErr.unavailable(NOT_SET_UP)) : Ok(backend);
}

// Where the running tab's browser is reached; null where it is gone, as its backend ends each at the
// end of its lifetime (an hour), or where this server's backend didn't make it.
function reach(browser: RunningBrowserRow): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => {
		const backend = await browserBackend();
		const reached = backend?.id === browser.backendId ? await backend.reach(browser.backendRef) : Err(ApiErr.notFound('browser', browser.backendRef));
		if (reached.isErr() && reached.error.kind === 'not_found') {
			return null;
		}
		return $(reached).cdpUrl;
	});
}

// Closes the browser for good, where its backend made it; one gone already is no failure.
async function destroy(running: RunningBrowser): Promise<void> {
	const backend = await browserBackend();
	if (backend?.id !== running.backendId) {
		return;
	}
	const closed = await backend.destroy(running.backendRef);
	if (closed.isErr() && closed.error.kind !== 'not_found') {
		log.warn('A browser could not be closed', {backendRef: running.backendRef, ...serializeError(closed.error)});
	}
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

// Where the tab's page is: its address and title, the title none where the page won't say.
async function whereIs(page: Page): Promise<TabAt> {
	const title = await Result.wrapAsync(() => bounded(page.title()));
	return {url: page.url(), title: title.unwrapOr('')};
}

/** A browser just opened: its backend, its ref there, where it is reached, its tab, and the sign-ins it and the profile agree on. */
type Launched = RunningBrowser & Required<EgressDevice> & {cdpUrl: string; synced: string};

// The sign-ins kept restored into a browser just opened, its first tab taken to `url` where one is
// given; a page that won't open leaves it where it got, the tab's to go on from.
async function openWith(context: BrowserContext, kept: Snapshot | null, url: string): Promise<Result<Pick<Launched, 'targetId' | 'synced'>, ApiError>> {
	if (kept !== null) {
		await restoreSnapshot(context, kept);
	}
	const [first] = context.pages();
	const tab = first === undefined ? await openTab(context) : (await targetIdOf(context, first)).map((targetId) => ({page: first, targetId}));
	if (tab.isErr()) {
		return tab;
	}
	if (url !== '') {
		const went = await goTo(tab.value.page, url);
		if (went.isErr()) {
			log.info('A tab opened again could not go back to its page', {kind: went.error.kind});
		}
	}
	// The cookies as the browser has them, which may differ in form from what was restored.
	const agreed = {cookies: await bounded(context.cookies()), origins: kept?.origins ?? []};
	return encryptSnapshot(agreed).map((synced) => ({targetId: tab.value.targetId, synced}));
}

// A new browser for the tab `tabId`, with the sign-ins kept so far restored into it, at `url` where
// one is given, what `record` came to with it; null where `record` says the tab is gone. One not
// recorded is closed again, not left behind. Where the profile browses from its owner's computer,
// the backend starts it going out through the one they claimed last, or refuses, none of theirs
// online: it is never started going out another way, the person having asked sites to see them
// where they are.
function launch<T>(connection: StoredConnectionRow, tabId: string, url: string, record: (launched: Launched) => Promise<Result<T | null, ApiError>>): Promise<Result<T | null, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackend());
		// A session of its own each time, the tab's id first: a browser of the tab's before, not yet
		// gone from its backend, never stands in the way of the new one.
		const fromComputer = $(await getBrowseFromComputer(connection.id));
		const {ref: backendRef, egressDevice} = $(
			await backend.create({
				tenant: connection.orgId,
				sessionId: `${tabId}-${randomBytes(4).toString('hex')}`,
				...(fromComputer ? {egress: {userId: connection.ownerUserId}} : {}),
			}),
		);
		const recorded = await Do<T | null, ApiError>(async ($$) => {
			const {cdpUrl} = $$(await backend.reach(backendRef));
			const kept = readSignIns(connection.id, $$(await getProfileCredential(connection.id)));
			const opened = $$(await inBrowser(cdpUrl, (context) => openWith(context, kept, url)));
			const egressDeviceId = egressDevice?.id ?? null;
			const egressDeviceName = egressDevice?.name ?? null;
			return $$(await record({backendId: backend.id, backendRef, egressDeviceId, egressDeviceName, cdpUrl, ...opened}));
		});
		if (recorded.isErr() || recorded.value === null) {
			await backend.destroy(backendRef);
		}
		return $(recorded);
	});
}

/** A tab whose browser runs, and where it is reached. */
export type Running = {browser: RunningBrowserRow; cdpUrl: string};

// A new tab, `whose` says, in a browser of its own, on no page.
function startTab(connection: StoredConnectionRow, whose: Pick<NewBrowserSession, 'agentId' | 'taskId' | 'threadId' | 'controller'>): Promise<Result<Running, ApiError>> {
	return Do(async ($) => {
		const id = randomBytes(10).toString('hex');
		const started = $(
			await launch(connection, id, '', async ({cdpUrl, ...launched}) =>
				Do(async ($$) => {
					const {backendId, backendRef, egressDeviceId, egressDeviceName, targetId, synced} = launched;
					const browser = $$(
						await createBrowser({
							id,
							orgId: connection.orgId,
							connectionId: connection.id,
							...whose,
							backendId,
							backendRef,
							egressDeviceId,
							egressDeviceName,
							targetId,
							synced,
						}),
					);
					return isRunning(browser) ? {browser, cdpUrl} : $$(Err(ApiErr.dbError(new Error('A tab just made is not running'))));
				}),
			),
		);
		return started ?? $(Err(ApiErr.dbError(new Error('A tab just made is gone'))));
	});
}

// The asleep tab's browser opened again, at the page it was at, holding the tab's lock, so uses of
// it at once open one: running, and whether this opened it; null where the tab is gone. One found
// running, opened by a use just before, is gone on in; one whose browser is gone is put to sleep
// first, its sign-ins as last saved.
function wakeTab(connection: StoredConnectionRow, tabId: string): Promise<Result<(Running & {woke: boolean}) | null, ApiError>> {
	return withBrowserLock(`wake/${tabId}`, () =>
		Do(async ($) => {
			const browser = $(await getBrowser(connection.id, tabId));
			if (browser === null) {
				return null;
			}
			if (isRunning(browser)) {
				const cdpUrl = $(await reach(browser));
				if (cdpUrl !== null) {
					return {browser, cdpUrl, woke: false};
				}
				$(await sleepBrowser(browser.id, {backendRef: browser.backendRef}, {url: browser.url, title: browser.title}));
			}
			return $(
				await launch(connection, browser.id, browser.url, async ({cdpUrl, ...launched}) =>
					Do(async ($$) => {
						if (!$$(await wakeBrowser(browser.id, launched))) {
							return null;
						}
						return {browser: {...browser, ...launched, state: 'running' as const, unread: true}, cdpUrl, woke: true};
					}),
				),
			);
		}),
	);
}

/** A tab ready for use: running, and whether it was just opened again, asleep or its browser gone, at the page it was at. */
type Ready = Running & {woke: boolean};

// The tab ready for use, opened again where it is asleep or its browser is gone; null where it is gone.
function ready(connection: StoredConnectionRow, browser: BrowserSessionRow): Promise<Result<Ready | null, ApiError>> {
	return Do(async ($) => {
		if (isRunning(browser)) {
			const cdpUrl = $(await reach(browser));
			if (cdpUrl !== null) {
				return {browser, cdpUrl, woke: false};
			}
		}
		return $(await wakeTab(connection, browser.id));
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

// What the running tab's browser changed of the sign-ins saved, and where its tab is; null where its
// browser is gone, saving nothing.
function saveRunning(browser: RunningBrowserRow): Promise<Result<TabAt | null, ApiError>> {
	return Do(async ($) => {
		const cdpUrl = $(await reach(browser));
		if (cdpUrl === null) {
			return null;
		}
		return $(
			await inBrowser(cdpUrl, async (context) => {
				const saved = await saveSignIns(browser, context);
				if (saved.isErr()) {
					return saved;
				}
				const tab = await currentTab(context, browser.targetId);
				return Ok(tab === null ? {url: browser.url, title: browser.title} : await whereIs(tab.page));
			}),
		);
	});
}

// Closes the tab for good where `only` says, with `save`, what its browser changed of the sign-ins
// saved first: what its row had as it was deleted, the thread waiting on it among it, or null where
// it wasn't. An asleep one's sign-ins were saved as it went to sleep. One whose row is gone
// meanwhile, as another closed it, is left alone; a browser that won't close is closed by its
// backend at the end of its lifetime.
function closeTab(browser: BrowserSessionRow, only: DeleteIf, save: boolean): Promise<Result<HandedBack | null, ApiError>> {
	return Do(async ($) => {
		if (!isRunning(browser)) {
			return $(await deleteBrowser(browser.id, {...only, state: 'asleep'}));
		}
		if (save) {
			$(await saveRunning(browser));
		}
		const had = $(await deleteBrowser(browser.id, {...only, backendRef: browser.backendRef}));
		if (had === null) {
			return null;
		}
		await destroy(browser);
		return had;
	});
}

// Puts the running tab to sleep where `only` says, saving what its browser changed of the sign-ins
// first, and where it is, then closes its browser; whether it did. One whose browser is gone sleeps
// at the page it was last seen at, saving nothing.
function sleepTab(browser: RunningBrowserRow, since: Date): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const at = $(await saveRunning(browser)) ?? {url: browser.url, title: browser.title};
		if (!$(await sleepBrowser(browser.id, {backendRef: browser.backendRef, since}, at))) {
			return false;
		}
		await destroy(browser);
		return true;
	});
}

/** Puts the tab to sleep where it is still unused since `since`, as the sweeper does with one left. */
export function sleepIdleTab(browser: BrowserSessionRow, since: Date): Promise<Result<boolean, ApiError>> {
	return isRunning(browser) ? sleepTab(browser, since) : Promise.resolve(Ok(false));
}

/**
 * The agent's tabs closed, every one, as it is deleted: what each browser changed of the sign-ins
 * saved where it can be, the person's still; a tab whose browser won't save is closed all the same.
 */
export function closeAgentsBrowsers(agentId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		for (const browser of $(await listAgentsBrowsers(agentId))) {
			const closed = await closeTab(browser, {}, true);
			if (closed.isErr()) {
				$(await closeTab(browser, {}, false));
			}
		}
	});
}

/** The profile's tabs closed, every one, saving nothing: the connection deleted. */
export function closeBrowsers(connectionId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		for (const browser of $(await listBrowsers(connectionId))) {
			$(await closeTab(browser, {}, false));
		}
	});
}

// What the tab's task is called, for the person and the agent; null for none, or one since deleted.
function taskTitle(browser: BrowserSessionRow): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => (browser.taskId === null ? null : ($(await getHoldingTask(browser.orgId, browser.taskId))?.title ?? null)));
}

/** A tab as the person is shown it: whose, for which task and why, and where it was last seen. */
export function tabView(browser: BrowserSessionRow): Promise<Result<BrowserTabView, ApiError>> {
	return Do(async ($) => {
		const {id, controller, reason, url, title} = browser;
		const task = $(await taskTitle(browser));
		return {id, controller, agentsTab: browser.agentId !== null, task, reason, url, title, asleep: browser.state === 'asleep', computer: browser.egressDeviceName};
	});
}

/** The profile's tabs as the person is shown them, the first opened first, each where it was last seen. */
export function browserView(connection: StoredConnectionRow): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const tabs: BrowserTabView[] = [];
		for (const browser of $(await listBrowsers(connection.id))) {
			tabs.push($(await tabView(browser)));
		}
		return {tabs, egress: $(await egressView(connection))};
	});
}

/** A tab of the person's own, on a blank page, to sign in to sites in through its live view. */
export function openTabForPerson(connection: StoredConnectionRow): Promise<Result<{id: string}, ApiError>> {
	return Do(async ($) => ({id: $(await startTab(connection, {agentId: null, taskId: null, threadId: null, controller: 'person'})).browser.id}));
}

// Why the person doesn't drive the tab: closed, or an agent's; null where they do, their own or an agent's handed over or taken.
function notPersons(browser: BrowserSessionRow | null): string | null {
	if (browser === null) {
		return TAB_CLOSED;
	}
	return browser.controller === 'person' ? null : AGENTS_AGAIN;
}

// The tab of the profile the person drives, their own or an agent's handed over or taken.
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

// Why an agent's tab can't be watched: asleep, or its browser gone, at the page it was last seen at,
// which its next step opens it at again. Watching it never opens it again.
function agentsTabAsleep(at: TabAt): string {
	const host = URL.canParse(at.url) ? new URL(at.url).hostname : '';
	const page = at.title !== '' ? ` at “${at.title}”` : host !== '' ? ` at ${host}` : '';
	return `The agent’s tab is asleep${page}, its browser closed. It opens again as the agent goes on in it.`;
}

/**
 * Any tab of the profile, and where it is reached, for its live view: one the person drives, their
 * own or an agent's handed over or taken, opened again at its page where it is asleep, as showing it
 * is a use of it; an agent's only where it runs, since watching it is none. Conflict where it is
 * closed, or is an agent's asleep.
 */
export function reachShownTab(connection: StoredConnectionRow, browserId: string): Promise<Result<Running, ApiError>> {
	return Do(async ($) => {
		const browser = $(await getBrowser(connection.id, browserId));
		if (browser === null) {
			return $(Err(ApiErr.conflict(TAB_CLOSED)));
		}
		if (browser.controller === 'person') {
			// Opening it is a use: the sweeper leaves it however long the person looks before doing anything.
			$(await touchBrowser(browser.id));
			return $(await ready(connection, browser)) ?? $(Err(ApiErr.conflict(TAB_CLOSED)));
		}
		const cdpUrl = isRunning(browser) ? $(await reach(browser)) : null;
		if (!isRunning(browser) || cdpUrl === null) {
			return $(Err(ApiErr.conflict(agentsTabAsleep(browser))));
		}
		return {browser, cdpUrl};
	});
}

/** Who drives the tab its live view shows, the agent or the person; or why the view ends: closed, or put to sleep. */
export function shownTab(connectionId: string, browserId: string): Promise<Result<Shown, ApiError>> {
	return Do(async ($): Promise<Shown> => {
		const browser = $(await getBrowser(connectionId, browserId));
		if (browser === null) {
			return {kind: 'ended', message: TAB_CLOSED};
		}
		if (browser.state === 'asleep') {
			return {kind: 'ended', message: browser.controller === 'person' ? TAB_ASLEEP : agentsTabAsleep(browser)};
		}
		return {kind: 'driven', by: browser.controller};
	});
}

/**
 * The person done with a tab they drive, `end`: what its browser changed of the sign-ins saved, as
 * they may have signed in; then, done or skipped, an agent's, handed over or taken, is the agent's
 * again as they left it, asleep or not, to be read before it is acted in, and their own is closed;
 * closed, any is. The thread waiting on an agent's is told after, as the tab is the agent's again or
 * gone (waiting.ts): skipped, that what it asked wasn't done. Only an agent's tab has a step to
 * skip. Given back and closed at once, as from two windows, it is one or the other, and the thread
 * is told once.
 */
export function finishPersonsTab(connection: StoredConnectionRow, browserId: string, end: TabEnd): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const browser = $(await personsBrowser(connection.id, browserId));
		if (end === 'skipped' && browser.agentId === null) {
			return $(Err(ApiErr.conflict(NOTHING_TO_SKIP)));
		}
		if (end === 'closed' || browser.agentId === null) {
			const had = $(await closeTab(browser, {controller: 'person'}, true));
			if (had === null) {
				return $(Err(ApiErr.conflict(notPersons($(await getBrowser(connection.id, browserId))) ?? TAB_CLOSED)));
			}
			// The thread waiting on it as it was closed, one that began waiting while its sign-ins
			// were saved among them.
			await tellWaiting(browser.id, 'closed', had);
			return;
		}
		const had = $(await saveAndHandBack(browser));
		if (had === null) {
			return $(Err(ApiErr.conflict(notPersons($(await getBrowser(connection.id, browserId))) ?? TAB_CLOSED)));
		}
		await tellWaiting(browser.id, end, had);
	});
}

/**
 * The agent's tab the person takes, at once, to drive it themselves, asleep or not: refused to its
 * agent until they give it back. A step of the agent's already under way finishes; the next is
 * refused. Conflict where it is closed, or is the person's already, their own or an agent's.
 */
export function takeAgentsTab(connection: StoredConnectionRow, browserId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const browser = $(await getBrowser(connection.id, browserId));
		if (browser === null) {
			return $(Err(ApiErr.conflict(TAB_CLOSED)));
		}
		if (browser.controller === 'person' || browser.agentId === null) {
			return $(Err(ApiErr.conflict(YOURS_ALREADY)));
		}
		if (!$(await takeBrowser(browser.id))) {
			// Closed or taken meanwhile, as from another window.
			const now = $(await getBrowser(connection.id, browserId));
			return $(Err(ApiErr.conflict(now === null ? TAB_CLOSED : YOURS_ALREADY)));
		}
	});
}

// The agent's tab the person has given back, what its browser changed of the sign-ins saved first,
// and where it is: what it had as they had it, for the thread waiting on it; null where it isn't the
// person's any more.
function saveAndHandBack(browser: BrowserSessionRow): Promise<Result<HandedBack | null, ApiError>> {
	return Do(async ($) => {
		if (isRunning(browser)) {
			const at = $(await saveRunning(browser));
			if (at !== null) {
				$(await touchBrowser(browser.id, at));
			}
		}
		return $(await handBackBrowser(browser.id));
	});
}

/**
 * An agent's tab ready for its step: its row, its page as Playwright drives it, whether it was just
 * opened again at the page it was at, whether it was opened again since the agent last read its
 * page (so the refs it has are of a page gone), how the agent's reading it is noted, and how a tab a
 * step opened is gone on in.
 */
export type AgentTab = {
	browser: RunningBrowserRow;
	page: Page;
	woke: boolean;
	unread: boolean;
	read: () => Promise<Result<void, ApiError>>;
	follow: (opened: Page) => Promise<Result<void, ApiError>>;
};

/** Why the agent can't use a tab by the id it gave: none of its own by that id. */
export function noSuchTab(tabId: string): ApiError {
	return ApiErr.conflict(
		`There is no tab ${tabId} of yours in this profile’s browser: it was closed, by you or the person, or the id isn’t one browser_open answered with. browser_open {url} opens a new tab.`,
	);
}

// The refusal of an agent's tools on its tab while the person has it, naming its task: handed over,
// with why, so the agent waits for the person; or taken by them, so it goes on elsewhere meanwhile.
// `told`, the caller's thread is told when the person is done with it (waiting.ts); otherwise the
// person is to say so.
function personsNowError(browser: BrowserSessionRow, told: boolean): Promise<Result<ApiError, ApiError>> {
	return Do(async ($) => {
		const task = $(await taskTitle(browser));
		const by = task === null ? '' : ` for the task “${task}”`;
		if (browser.reason === null) {
			const after = told
				? 'You are told when they do, even after your turn ends: then read the page with browser_read before acting in it, as they may have changed it.'
				: 'Once it is given back, read the page with browser_read before acting in it, as they may have changed it.';
			return ApiErr.conflict(`The person took over tab ${browser.id}${by} to use it themselves. Nothing can be done in it until they give it back; your other tabs still work. ${after}`);
		}
		const after = told
			? 'You are told when they do, even after your turn ends: then read the page with browser_read and go on from it as they left it.'
			: 'Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.';
		return ApiErr.conflict(`Tab ${browser.id} was handed to the person${by}, asking: “${asked(browser.reason)}” Nothing can be done in it until they give it back. ${after}`);
	});
}

// Refused the agent's tab the person has: its thread noted as waiting on it, where it has one and
// none waits yet, so the refusal says whether it is told when they are done.
function refusedWhilePersons(browser: BrowserSessionRow, user: TabUser): Promise<Result<ApiError, ApiError>> {
	return Do(async ($) => {
		const told = $(await waitOnTab(browser, user));
		return $(await personsNowError(browser, told));
	});
}

// The agent's tab by its id, as it gave it: refused where it is none of the agent's, or the person has it.
function agentsTab(connection: StoredConnectionRow, user: TabUser, tabId: string): Promise<Result<BrowserSessionRow, ApiError>> {
	return Do(async ($) => {
		const browser = $(await getBrowser(connection.id, tabId));
		if (browser === null || browser.agentId !== user.agentId) {
			return $(Err(noSuchTab(tabId)));
		}
		if (browser.controller === 'person') {
			return $(Err($(await refusedWhilePersons(browser, user))));
		}
		return browser;
	});
}

// What `use` came to in the tab's page, noting the use, and where the tab is after, for the sweeper
// and the list; a tab a step opened, as a sign-in's popup, gone on in with `follow`. A browser left
// with no tab, as a site closed its last, gets one at the page the tab was at, as opened again.
function inTab<T>(running: Ready, use: (tab: AgentTab) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	const {browser, cdpUrl} = running;
	return inBrowser(cdpUrl, (context) =>
		Do(async ($) => {
			const found = await currentTab(context, browser.targetId);
			const lost = found === null;
			let tab: Tab = found ?? $(await openTab(context));
			if (lost && browser.url !== '') {
				$(await goTo(tab.page, browser.url));
			}
			if (lost) {
				$(await setBrowserUnread(browser.id, true));
			}
			if (tab.targetId !== browser.targetId) {
				$(await setBrowserTab(browser.id, tab.targetId));
			}
			$(await touchBrowser(browser.id));
			const follow = (opened: Page) =>
				Do<void, ApiError>(async ($$) => {
					const targetId = $$(await targetIdOf(context, opened));
					$$(await setBrowserTab(browser.id, targetId));
					tab = {page: opened, targetId};
				});
			const unread = browser.unread || running.woke || lost;
			const read = () => (unread ? setBrowserUnread(browser.id, false) : Promise.resolve(Ok(undefined)));
			const used = await use({browser: {...browser, targetId: tab.targetId}, page: tab.page, woke: running.woke || lost, unread, read, follow});
			$(await touchBrowser(browser.id, await whereIs(tab.page)));
			return $(used);
		}),
	);
}

/**
 * What `use` came to in the agent's tab `tabId`, its browser opened again at the page it was at
 * where it is asleep or gone. Refused while the person has it, handed over or taken, the caller's
 * thread then noted as waiting on it, and for a tab of none of the agent's.
 */
export function inAgentsTab<T>(connection: StoredConnectionRow, user: TabUser, tabId: string, use: (tab: AgentTab) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const browser = $(await agentsTab(connection, user, tabId));
		// Noted as used before its browser is reached, so the sweeper doesn't put it to sleep meanwhile.
		$(await touchBrowser(browser.id));
		const running = $(await ready(connection, browser));
		if (running === null) {
			return $(Err(noSuchTab(tabId)));
		}
		return $(await inTab(running, use));
	});
}

/**
 * What `use` came to in a new tab of the agent's, for the task it is opened for, in a browser of its
 * own, noting the opener's thread, where it has one, for its chat to show it (chat-tabs.ts); one
 * `use` fails in is closed again, the agent never having had its id.
 */
export function inNewTab<T>(connection: StoredConnectionRow, opener: TabUser, use: (tab: AgentTab) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const threadId = $(await callersThread(opener));
		const started = $(await startTab(connection, {...opener, threadId, controller: 'agent'}));
		const used = await inTab({...started, woke: false}, use);
		if (used.isErr()) {
			await closeTab(started.browser, {}, false);
		}
		return $(used);
	});
}

/**
 * Hands the agent's tab over, with why, to the person, asleep or not: the agent keeps it, and the
 * caller's thread, where it has one, is told when they are done with it (waiting.ts). Whether it is.
 */
export function handOverTab(connection: StoredConnectionRow, user: TabUser, tabId: string, reason: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const browser = $(await agentsTab(connection, user, tabId));
		const thread = $(await callersThread(user));
		if (!$(await handOverBrowser(browser.id, user.agentId, reason, thread))) {
			return $(Err(ApiErr.conflict(`Tab ${tabId} was closed, handed over or taken by the person meanwhile, so nothing was handed over.`)));
		}
		return thread !== null;
	});
}

/**
 * Closes the agent's tab, saving what its browser changed of the sign-ins first; whether there was
 * one to close. Refused while the person has it, the caller's thread then noted as waiting on it.
 */
export function closeAgentsTab(connection: StoredConnectionRow, user: TabUser, tabId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const browser = $(await getBrowser(connection.id, tabId));
		if (browser === null || browser.agentId !== user.agentId) {
			return false;
		}
		if (browser.controller === 'person') {
			return $(Err($(await refusedWhilePersons(browser, user))));
		}
		return $(await closeTab(browser, {controller: 'agent'}, true)) !== null;
	});
}

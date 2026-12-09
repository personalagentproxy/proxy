import {randomBytes} from 'node:crypto';

import type {Browser, BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';
import type {BrowserBackend} from '@proxy/backends/browser/backend';
import {profileRows, touchBrowserTab, withProfileLock, type BrowserSessionRow, type BrowserTabRow, type LeftSince, type NewBrowserTab, type ProfileRows} from '@proxy/db/browser-session';
import {listMemberNames} from '@proxy/db/organization';
import {getHoldingTask} from '@proxy/db/task';
import type {BrowserTabView, BrowserView} from '@proxy/contracts/connections';

import {browserBackend} from '../../backends/backends';
import type {StoredConnectionRow} from '../../connections/managed';
import {log, serializeError} from '../../observability/log';
import {isHeldFor} from '../lease';
import {inBrowser, unreachable} from './cdp';
import {decryptSnapshot, encryptSnapshot, restoreSnapshot, takeSnapshot, type Snapshot} from './snapshot';
import {closeTargets, listTargets, openedBy, openPage, pageOf, targetIdOf, type Target} from './targets';

/**
 * A browser profile's browser (schema.prisma BrowserSession), at most one a profile, and its tabs
 * (BrowserTab), sharing its one cookie store, so many tasks browse a profile at once. A task browses
 * in its newest tab, or one a task above it still under way holds (../lease.ts), opened by its first
 * call, the browser started where none runs with the sign-ins kept restored; a tab its pages open
 * is the task's too. An agent hands its tab over for a step only a person can do, the task's tools
 * refused until one of the people the profile is shared with gives it back; each of them opens tabs
 * of their own too. What the browser holds is saved as the connection's credential whenever a tab
 * closes or is given back, and the browser closes once it has no tabs left. Each change to the
 * browser holds the profile's lease (`withProfileLock`); using a tab doesn't, so tasks browse at
 * once. Every call reaches the browser anew, so either api instance serves it.
 */

const NOT_SET_UP = 'Browser profiles are not set up on this server: there is no browser backend.';
const TAB_CLOSED = 'The tab was closed.';
const AGENTS_AGAIN = 'The agent has the tab again.';
const ANOTHER_MEMBERS = 'This tab is another member’s own: only they see and use it.';
const BROWSER_CLOSED = 'The browser closed just now. Try again.';

async function requireBackend(): Promise<Result<BrowserBackend, ApiError>> {
	const backend = await browserBackend();
	return backend === null ? Err(ApiErr.unavailable(NOT_SET_UP)) : Ok(backend);
}

/** The profile's browser, reached, and whether the call reaching it started it. */
type Reached = {session: BrowserSessionRow; cdpUrl: string; started: boolean};

// The profile's browser, reached; null where none runs. One its backend no longer has, as it ends
// each at the end of its lifetime (an hour), or that this server's backend didn't make, is gone:
// its rows go, and the next call starts another, the sign-ins last saved restored into it.
function reachBrowser(rows: ProfileRows): Promise<Result<Reached | null, ApiError>> {
	return Do(async ($) => {
		const session = $(await rows.session());
		if (session === null) {
			return null;
		}
		const backend = $(await requireBackend());
		const reached = backend.id === session.backendId ? await backend.reach(session.backendRef) : Err(ApiErr.notFound('browser', session.backendRef));
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await rows.endSession(session.id));
			return null;
		}
		return {session, cdpUrl: $(reached).cdpUrl, started: false};
	});
}

// Under the lease: closes the browser for good, its rows going. One that won't close is closed by
// its backend at the end of its lifetime.
function closeSession(rows: ProfileRows, session: BrowserSessionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const backend = await browserBackend();
		const closed = backend?.id === session.backendId ? await backend.destroy(session.backendRef) : Ok(undefined);
		if (closed.isErr() && closed.error.kind !== 'not_found') {
			log.warn('A browser could not be closed', {sessionId: session.id, ...serializeError(closed.error)});
		}
		$(await rows.endSession(session.id));
	});
}

// The sign-ins kept so far; none for a profile never used, or one whose credential can't be read
// any more, as under another encryption key, which the next save replaces.
function keptSignIns(connectionId: string, credential: string | null): Snapshot | null {
	if (credential === null) {
		return null;
	}
	const snapshot = decryptSnapshot(credential);
	if (snapshot.isErr()) {
		log.warn('A browser profile’s sign-ins could not be read; its browser starts empty', {connectionId, kind: snapshot.error.kind});
		return null;
	}
	return snapshot.value;
}

// What the browser holds saved as the profile's credential, encrypted, with what was saved before
// of origins no page is open on.
function saveSignIns(rows: ProfileRows, session: BrowserSessionRow, context: BrowserContext): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const kept = keptSignIns(session.connectionId, $(await rows.credential()));
		const taken = await Result.wrapAsync(() => takeSnapshot(context, kept));
		const snapshot = $(taken.mapErr(unreachable));
		$(await rows.saveCredential($(encryptSnapshot(snapshot))));
	});
}

// Under the lease: the profile's browser, the one running, or a new one with the sign-ins kept so
// far restored into it; one not recorded or restored is not left behind.
function runBrowser(rows: ProfileRows, orgId: string): Promise<Result<Reached, ApiError>> {
	return Do(async ($) => {
		const running = $(await reachBrowser(rows));
		if (running !== null) {
			return running;
		}
		const backend = $(await requireBackend());
		const id = randomBytes(10).toString('hex');
		const backendRef = $(await backend.create({tenant: orgId, sessionId: id}));
		const started = await Do<Reached, ApiError>(async ($$) => {
			const session = $$(await rows.startSession({id, orgId, backendId: backend.id, backendRef}));
			const {cdpUrl} = $$(await backend.reach(backendRef));
			const snapshot = keptSignIns(session.connectionId, $$(await rows.credential()));
			if (snapshot !== null) {
				$$(await inBrowser(cdpUrl, async (context) => Ok(await restoreSnapshot(context, snapshot))));
			}
			return {session, cdpUrl, started: true};
		});
		if (started.isErr()) {
			await backend.destroy(backendRef);
			await rows.endSession(id);
		}
		return $(started);
	});
}

/** What is open in the browser: its tabs as it has them, and the rows of those it has. */
type Open = {targets: Target[]; tabs: BrowserTabRow[]};

// The rows of tabs the browser no longer has, as one a site closed, go. The rows are read first:
// one is recorded only once its tab is open, so a tab recorded meanwhile is never taken for gone.
function readOpen(rows: ProfileRows, session: BrowserSessionRow, browser: Browser): Promise<Result<Open, ApiError>> {
	return Do(async ($) => {
		const all = $(await rows.tabs(session.id));
		const targets = $(await listTargets(browser));
		const live = new Set(targets.map((target) => target.targetId));
		$(await rows.deleteTabs(all.filter((tab) => !live.has(tab.targetId)).map((tab) => tab.id)));
		return {targets, tabs: all.filter((tab) => live.has(tab.targetId))};
	});
}

// Under the lease, in the browser `reached`: a tab whose `whose` says, on a blank page: on a browser
// just started, the one it opened with. For a task, the tab another call of it opened meanwhile,
// where one did. Refused where the browser closed meanwhile.
function openTab(rows: ProfileRows, reached: Reached, context: BrowserContext, browser: Browser, whose: Omit<NewBrowserTab, 'targetId'>): Promise<Result<BrowserTabRow, ApiError>> {
	return Do(async ($) => {
		const session = $(await rows.session());
		if (session?.id !== reached.session.id) {
			return $(Err(ApiErr.conflict(BROWSER_CLOSED)));
		}
		const open = $(await readOpen(rows, session, browser));
		const tasks = whose.heldByTaskId === null ? undefined : open.tabs.findLast((each) => each.heldByTaskId === whose.heldByTaskId && each.controller === 'agent');
		if (tasks !== undefined) {
			return tasks;
		}
		const first = reached.started ? open.targets.find((target) => !open.tabs.some((tab) => tab.targetId === target.targetId)) : undefined;
		const targetId = first?.targetId ?? $(await openPage(context));
		const [recorded] = $(await rows.recordTabs(session.id, [{...whose, targetId}]));
		return $(requirePresent(recorded, ApiErr.conflict(BROWSER_CLOSED)));
	});
}

// The profile's browser reached, started holding the lease where none runs.
function startedBrowser(connection: StoredConnectionRow, running: Reached | null): Promise<Result<Reached, ApiError>> {
	return running === null ? withProfileLock(connection.id, (rows) => runBrowser(rows, connection.orgId)) : Promise.resolve(Ok(running));
}

// Under the lease: what the browser holds saved, then the tabs `pick` chooses closed, with the popups
// they opened that no row has, and the browser once it has no tabs left; how many, null where no
// browser runs. With `since`, the sweeper's, only those still left once saved, not one used meanwhile.
function closeTabs(rows: ProfileRows, pick: (open: Open) => BrowserTabRow[], since?: LeftSince): Promise<Result<number | null, ApiError>> {
	return Do(async ($) => {
		const reached = $(await reachBrowser(rows));
		if (reached === null) {
			return null;
		}
		const {session} = reached;
		const {closed, left} = $(
			await inBrowser(reached.cdpUrl, (context, browser) =>
				Do(async ($$) => {
					const open = $$(await readOpen(rows, session, browser));
					const picked = pick(open).map((tab) => tab.id);
					$$(await saveSignIns(rows, session, context));
					const deleted = new Set($$(await rows.deleteTabs(picked, since)));
					const ids = open.tabs.filter((tab) => deleted.has(tab.id)).map((tab) => tab.targetId);
					const known = open.tabs.map((tab) => tab.targetId);
					$$(await closeTargets(browser, [...ids, ...openedBy(open.targets, ids, known).map((target) => target.targetId)]));
					return {closed: ids.length, left: open.tabs.length - ids.length};
				}),
			),
		);
		if (left === 0) {
			$(await closeSession(rows, session));
		}
		return closed;
	});
}

// Whether the member drives the tab: one handed over, or their own.
function drivable(tab: BrowserTabRow, userId: string): boolean {
	return tab.controller === 'person' && (tab.heldByTaskId !== null || tab.openedByUserId === userId);
}

// Why the member doesn't drive the tab: closed, an agent's, or another member's own; null where they do.
function notPersons(tab: BrowserTabRow | null, userId: string): string | null {
	if (tab === null) {
		return TAB_CLOSED;
	}
	if (tab.controller !== 'person') {
		return AGENTS_AGAIN;
	}
	return drivable(tab, userId) ? null : ANOTHER_MEMBERS;
}

// The tab of the profile's browser the member drives, their own or one handed over.
function personsTab(rows: ProfileRows, tabId: string, userId: string): Promise<Result<BrowserTabRow, ApiError>> {
	return Do(async ($) => {
		const tab = $(await rows.tab(tabId));
		const why = notPersons(tab, userId);
		return why === null && tab !== null ? tab : $(Err(ApiErr.conflict(why ?? TAB_CLOSED)));
	});
}

/** The tabs open in the profile's browser as the member is shown them; where another member's own is, not. */
export function browserView(connectionId: string, userId: string): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const rows = profileRows(connectionId);
		const reached = $(await reachBrowser(rows));
		if (reached === null) {
			return {tabs: []};
		}
		const {orgId} = reached.session;
		const open = $(await inBrowser(reached.cdpUrl, (_context, browser) => readOpen(rows, reached.session, browser)));
		const openers = new Set(open.tabs.flatMap((tab) => tab.openedByUserId ?? []));
		const names = new Map($(await listMemberNames([...openers].map((opener) => ({orgId, userId: opener})))).map((member) => [member.userId, member.name]));
		const titles = new Map<string, string>();
		for (const taskId of new Set(open.tabs.flatMap((tab) => tab.heldByTaskId ?? []))) {
			const task = $(await getHoldingTask(orgId, taskId));
			if (task !== null) {
				titles.set(taskId, task.title);
			}
		}
		const tabs = open.tabs.map((tab): BrowserTabView => {
			const target = open.targets.find((each) => each.targetId === tab.targetId);
			const others = tab.openedByUserId !== null && tab.openedByUserId !== userId;
			return {
				id: tab.id,
				controller: tab.controller,
				task: tab.heldByTaskId === null ? null : (titles.get(tab.heldByTaskId) ?? null),
				reason: tab.reason,
				openedBy: tab.openedByUserId === null ? null : {name: names.get(tab.openedByUserId) ?? null},
				drivable: drivable(tab, userId),
				url: others ? '' : (target?.url ?? ''),
				title: others ? '' : (target?.title ?? ''),
			};
		});
		return {tabs};
	});
}

/** A tab of the member's own in the profile's browser, on a blank page, to sign in to sites in through its live view; the browser started where none runs. */
export function openTabForPerson(connection: StoredConnectionRow, userId: string): Promise<Result<{id: string}, ApiError>> {
	return Do(async ($) => {
		const reached = $(await startedBrowser(connection, $(await reachBrowser(profileRows(connection.id)))));
		const whose = {heldByTaskId: null, openedByUserId: userId, controller: 'person' as const};
		const tab = $(await inBrowser(reached.cdpUrl, (context, browser) => withProfileLock(connection.id, (rows) => openTab(rows, reached, context, browser, whose))));
		return {id: tab.id};
	});
}

/** The tab of the profile's browser the member drives, and where its browser is reached, for its live view; conflict where they don't, or it is closed. */
export function reachPersonsTab(connectionId: string, tabId: string, userId: string): Promise<Result<{tab: BrowserTabRow; cdpUrl: string}, ApiError>> {
	return Do(async ($) => {
		const rows = profileRows(connectionId);
		const tab = $(await personsTab(rows, tabId, userId));
		const reached = $(await reachBrowser(rows));
		return {tab, cdpUrl: $(requirePresent(reached, ApiErr.conflict(TAB_CLOSED))).cdpUrl};
	});
}

/** Why the member no longer drives the tab, closed or an agent's again; null while they do. */
export function noLongerPersons(connectionId: string, tabId: string, userId: string): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => notPersons($(await profileRows(connectionId).tab(tabId)), userId));
}

/**
 * The member done with a tab they drive: what the browser holds saved, as they may have signed in;
 * then, `giveBack`, a tab handed over is the agent's again as they left it, and any other is closed,
 * as is the browser with no tabs left. Holding the lease, so one closed or given back meanwhile isn't again.
 */
export function finishPersonsTab(connection: StoredConnectionRow, tabId: string, userId: string, giveBack: boolean): Promise<Result<void, ApiError>> {
	return withProfileLock(connection.id, (rows) =>
		Do(async ($) => {
			const tab = $(await personsTab(rows, tabId, userId));
			if (!giveBack || tab.heldByTaskId === null) {
				const closed = $(await closeTabs(rows, (open) => open.tabs.filter((each) => each.id === tab.id)));
				return closed === null ? $(Err(ApiErr.conflict(TAB_CLOSED))) : undefined;
			}
			const reached = $(requirePresent($(await reachBrowser(rows)), ApiErr.conflict(TAB_CLOSED)));
			$(await inBrowser(reached.cdpUrl, (context) => saveSignIns(rows, reached.session, context)));
			$(await rows.handBack(tab.id));
		}),
	);
}

/** The connection's browser closed, every tab of it, saving nothing, where one is open: the connection deleted. */
export function closeBrowser(connectionId: string): Promise<Result<void, ApiError>> {
	return withProfileLock(connectionId, (rows) =>
		Do(async ($) => {
			const session = $(await rows.session());
			if (session !== null) {
				$(await closeSession(rows, session));
			}
		}),
	);
}

/**
 * Closes the connection's browser before it moves to another organization, saving what it holds
 * first; one that won't close is left to close on its own, its rows moving with the connection.
 */
export async function closeBeforeMove(connection: StoredConnectionRow): Promise<void> {
	const closed = await withProfileLock(connection.id, (rows) => closeTabs(rows, (open) => open.tabs));
	if (closed.isErr()) {
		log.warn('A browser could not be closed before its connection moved', {connectionId: connection.id, ...serializeError(closed.error)});
	}
}

/**
 * Closes the tabs of the profile's browser left as `since` says, saving what the browser holds
 * first, and the browser once it has no tabs left, as one with none since `since.emptyBrowser`.
 * What is left is read again as they close, so a tab used, handed over or given back since is kept.
 */
export function sweepProfile(connectionId: string, since: LeftSince): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await withProfileLock(connectionId, (rows) => closeTabs(rows, (open) => open.tabs, since)));
	});
}

/** Whether the profile is shared with anyone, so a tab handed over is everyone's it is shared with; a built-in never is. */
export function isShared(connection: Pick<StoredConnectionRow, 'sharedWithEveryone' | 'shares'>): boolean {
	return connection.sharedWithEveryone || connection.shares.length > 0;
}

// The refusal of a task's tools while a tab of its is handed over, naming the task, whom to and
// why, so the agent waits for them.
function handedOverError(connection: StoredConnectionRow, tab: BrowserTabRow): Promise<Result<ApiError, ApiError>> {
	return Do(async ($) => {
		const task = tab.heldByTaskId === null ? null : $(await getHoldingTask(connection.orgId, tab.heldByTaskId));
		const by = task === null ? '' : ` by the task “${task.title}”`;
		const whom = isShared(connection) ? 'the people this profile is shared with, the person among them' : 'the person';
		const reason = tab.reason ?? '';
		// The reason is the agent's own words: a sentence of its own, ended where it isn't.
		const ended = /[.!?]$/.test(reason) ? reason : `${reason}.`;
		return ApiErr.conflict(
			`This task’s tab in the profile’s browser was handed${by} to ${whom}, asking: “${ended}” Nothing can be done in this task’s tabs until it is given back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
		);
	});
}

// Holding the lease, the tabs recorded in the session's browser, where it is still open.
function recordTabs(connectionId: string, sessionId: string, tabs: NewBrowserTab[]): Promise<Result<BrowserTabRow[], ApiError>> {
	return withProfileLock(connectionId, (rows) => rows.recordTabs(sessionId, tabs));
}

// The browser's tabs, and those of them that are the task's, the newest last: held by it, or by a
// task above it still under way, each holder asked about once; refused while one is handed over.
function tasksTabs(connection: StoredConnectionRow, session: BrowserSessionRow, browser: Browser, taskId: string): Promise<Result<{open: Open; held: BrowserTabRow[]}, ApiError>> {
	return Do(async ($) => {
		const open = $(await readOpen(profileRows(connection.id), session, browser));
		const ours = new Set<string>();
		for (const holder of new Set(open.tabs.flatMap((tab) => tab.heldByTaskId ?? []))) {
			if ($(await isHeldFor({id: holder, orgId: connection.orgId, heldByTaskId: holder}, taskId))) {
				ours.add(holder);
			}
		}
		const held = open.tabs.filter((tab) => tab.heldByTaskId !== null && ours.has(tab.heldByTaskId));
		const handed = held.find((tab) => tab.controller === 'person');
		if (handed !== undefined) {
			return $(Err($(await handedOverError(connection, handed))));
		}
		return {open, held};
	});
}

// The task's newest tab, of those it holds and those their pages opened that no row has, as a
// sign-in's popup a page opened on its own, each recorded the task's holding the tab that opened it.
function newestOf(connectionId: string, session: BrowserSessionRow, {open, held}: {open: Open; held: BrowserTabRow[]}): Promise<Result<BrowserTabRow | undefined, ApiError>> {
	return Do(async ($) => {
		const holders = new Map(held.map((tab) => [tab.targetId, tab.heldByTaskId]));
		const known = open.tabs.map((tab) => tab.targetId);
		const opened = openedBy(open.targets, holders.keys(), known);
		if (opened.length === 0) {
			return held.at(-1);
		}
		const adopting = opened.map((target): NewBrowserTab => {
			const holder = holders.get(target.openerId ?? '') ?? null;
			holders.set(target.targetId, holder);
			return {targetId: target.targetId, heldByTaskId: holder, openedByUserId: null, controller: 'agent'};
		});
		return [...held, ...$(await recordTabs(connectionId, session.id, adopting))].at(-1);
	});
}

/** A task's tab, with its page as Playwright drives it. */
export type TaskTab = {tab: BrowserTabRow; page: Page};

// What `use` came to in the tab, its use noted for the sweeper.
function useTab<T>(context: BrowserContext, tab: BrowserTabRow, use: (tab: TaskTab) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const page = await pageOf(context, tab.targetId);
		if (page === null) {
			return $(Err(ApiErr.conflict('This task’s tab closed just now. Try again.')));
		}
		$(await touchBrowserTab(tab.id));
		return $(await use({tab, page}));
	});
}

/**
 * What `use` came to in the task's newest tab of the profile's browser: one opened for it where it
 * has none and `opening`, with the browser started where none runs; null where it has none
 * otherwise. Refused while one of the task's tabs is handed over.
 */
export function inTasksTab<T>(connection: StoredConnectionRow, taskId: string, opening: boolean, use: (tab: TaskTab) => Promise<Result<T, ApiError>>): Promise<Result<T | null, ApiError>> {
	return Do(async ($) => {
		const running = $(await reachBrowser(profileRows(connection.id)));
		if (running === null && !opening) {
			return null;
		}
		const reached = $(await startedBrowser(connection, running));
		const whose = {heldByTaskId: taskId, openedByUserId: null, controller: 'agent' as const};
		return $(
			await inBrowser(reached.cdpUrl, (context, browser) =>
				Do(async ($$) => {
					const tabs = $$(await tasksTabs(connection, reached.session, browser, taskId));
					const newest = $$(await newestOf(connection.id, reached.session, tabs));
					if (newest === undefined && !opening) {
						return null;
					}
					const tab = newest ?? $$(await withProfileLock(connection.id, (rows) => openTab(rows, reached, context, browser, whose)));
					return $$(await useTab(context, tab, use));
				}),
			),
		);
	});
}

/**
 * Records the tab a step in the task's tab opened, as a sign-in's popup, as the task's, at once: the
 * browser no longer says what opened it once the tab that did closes.
 */
export function keepOpened(connectionId: string, tab: BrowserTabRow, page: Page): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const targetId = $(await targetIdOf(page.context(), page));
		$(await recordTabs(connectionId, tab.sessionId, [{targetId, heldByTaskId: tab.heldByTaskId, openedByUserId: null, controller: 'agent'}]));
	});
}

/** Hands the task's tab over, with why, to the people the profile is shared with; the task keeps holding it. */
export function handOverTab(connectionId: string, tab: BrowserTabRow, reason: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const taskId = tab.heldByTaskId;
		const handed = taskId !== null && $(await withProfileLock(connectionId, (rows) => rows.handOver(tab.id, taskId, reason)));
		if (!handed) {
			return $(Err(ApiErr.conflict('This task’s tab was closed or handed over meanwhile, so nothing was handed over. Open the page again with browser_open.')));
		}
	});
}

/**
 * Closes the tabs the task itself holds, with those their pages opened that no one has, saving
 * what the browser holds first, and the browser once it has no tabs left; how many, and how many it
 * works in that a task above it holds, left to that task.
 */
export function closeForTask(connection: StoredConnectionRow, taskId: string): Promise<Result<{closed: number; ofTasksAbove: number}, ApiError>> {
	return Do(async ($) => {
		const reached = $(await reachBrowser(profileRows(connection.id)));
		if (reached === null) {
			return {closed: 0, ofTasksAbove: 0};
		}
		const {held} = $(await inBrowser(reached.cdpUrl, (_context, browser) => tasksTabs(connection, reached.session, browser, taskId)));
		const own = new Set(held.filter((tab) => tab.heldByTaskId === taskId).map((tab) => tab.id));
		const closing = (open: Open) => open.tabs.filter((tab) => own.has(tab.id) && tab.controller === 'agent');
		const closed = own.size === 0 ? 0 : ($(await withProfileLock(connection.id, (rows) => closeTabs(rows, closing))) ?? 0);
		return {closed, ofTasksAbove: held.length - own.size};
	});
}

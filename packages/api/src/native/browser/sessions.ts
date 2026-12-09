import {randomBytes} from 'node:crypto';

import type {Browser, BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';
import type {BrowserBackend} from '@proxy/backends/browser/backend';
import {
	createBrowserSession,
	createBrowserTab,
	deleteBrowserSession,
	deleteBrowserSessionWithoutTabs,
	deleteBrowserTabs,
	deleteBrowserTabsAsListed,
	getBrowserSession,
	getBrowserTab,
	handBackBrowserTab,
	handOverBrowserTab,
	listBrowserTabs,
	touchBrowserSession,
	touchBrowserTab,
	type BrowserSessionRow,
	type BrowserTabRow,
} from '@proxy/db/browser-session';
import {getConnectionWithCredentialById, updateConnectionCredential} from '@proxy/db/connection';
import {listMemberNames} from '@proxy/db/organization';
import {getHoldingTask} from '@proxy/db/task';
import type {BrowserTabView, BrowserView} from '@proxy/contracts/connections';

import {browserBackend} from '../../backends/backends';
import type {StoredConnectionRow} from '../../connections/managed';
import {log, serializeError} from '../../observability/log';
import {isHeldFor} from '../lease';
import {inBrowser} from './cdp';
import {decryptSnapshot, encryptSnapshot, restoreSnapshot, takeSnapshot, type Snapshot} from './snapshot';
import {closeTargets, listTargets, openedBy, openPage, pageOf, targetIdOf, type Target} from './targets';

/**
 * A browser profile's browser (schema.prisma BrowserSession), at most one a profile, as the backend
 * runs it and the rows record it, and its tabs (BrowserTab), which share its one cookie store, as a
 * browser's tabs do, so many tasks browse a profile at once and every sign-in made in one is the
 * others' too. A task browses in a tab of its own, its newest, opened by its first call, with the
 * browser started where none runs, the sign-ins kept so far restored into it; a tab a page of its
 * opens, as a sign-in's popup or a link to a new tab, is the task's too, recorded by the step that
 * opened it, or found on the task's next call where the page opened it on its own. A tab is the
 * task's where it or a task above it, still under way, holds it (../lease.ts), though only the task
 * holding it closes it; a finished task's tabs are never taken up again: they are closed, and the
 * next task opens its own. An agent
 * that reaches a step only the person can do, a sign-in, a code a site asks for or a CAPTCHA, hands
 * its tab over with why: it is then the people's the profile is shared with, the person among them,
 * any of whom takes it on the connection's page and gives it back, while its task keeps holding it,
 * and nothing is done in that task's tabs until it is given back, other tasks going on in theirs.
 * Each of them opens tabs of their own too, on a blank page, to sign in anywhere with the live
 * view's address bar: a member's own tab is theirs alone to see, drive and close, shown to the
 * others as in use by them. What the browser holds is saved as the connection's credential
 * whenever a tab closes, is given back or the browser closes, since a site may have renewed a
 * sign-in or someone signed in somewhere; the browser closes once it has no tabs left, and a call
 * opening a tab in one on its way out starts another. Every step reaches the browser anew, so
 * either api instance serves it, and several drive it at once.
 */

const NOT_SET_UP = 'Browser profiles are not set up on this server: there is no browser backend.';

async function requireBackend(): Promise<Result<BrowserBackend, ApiError>> {
	const backend = await browserBackend();
	if (backend === null) {
		return Err(ApiErr.unavailable(NOT_SET_UP));
	}
	return Ok(backend);
}

// The backend that made the session's browser, where it is this server's.
async function backendOf(session: BrowserSessionRow): Promise<BrowserBackend | null> {
	const backend = await browserBackend();
	return backend?.id === session.backendId ? backend : null;
}

// The backend that made the session's browser, or unavailable where this server hasn't got it.
async function requireBackendOf(session: BrowserSessionRow): Promise<Result<BrowserBackend, ApiError>> {
	const backend = await backendOf(session);
	if (backend === null) {
		return Err(ApiErr.unavailable(NOT_SET_UP));
	}
	return Ok(backend);
}

// Closes the session's browser and removes its row, its tabs' with it; a browser the backend no
// longer knows is closed already. One made by a backend this server no longer has can't be asked
// to close: its row goes, and the service that ran it closes it on its own time limit.
function closeBrowserSession(session: BrowserSessionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const backend = await backendOf(session);
		const closed = backend === null ? Ok(undefined) : await backend.destroy(session.backendRef);
		if (closed.isErr() && closed.error.kind !== 'not_found') {
			return $(closed);
		}
		$(await deleteBrowserSession(session.id));
	});
}

// Closes a session on the way out of something that failed, which is what is reported.
async function closeQuietly(session: BrowserSessionRow): Promise<void> {
	const closed = await closeBrowserSession(session);
	if (closed.isErr()) {
		log.warn('A browser could not be closed', {sessionId: session.id, ...serializeError(closed.error)});
	}
}

/** The profile's browser, reached: its row, where it is, and whether the call reaching it started it. */
type Reached = {session: BrowserSessionRow; cdpUrl: string; started: boolean};

// The session's browser, reached; null where it is gone, as when its service closed it, whose row
// then goes too, with its tabs'.
function reachSession(session: BrowserSessionRow): Promise<Result<Reached | null, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackendOf(session));
		const reached = await backend.reach(session.backendRef);
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowserSession(session.id));
			return null;
		}
		return {session, cdpUrl: $(reached).cdpUrl, started: false};
	});
}

// The connection's browser, reached; null where none runs.
function reachBrowser(connectionId: string): Promise<Result<Reached | null, ApiError>> {
	return Do(async ($) => {
		const session = $(await getBrowserSession(connectionId));
		if (session === null) {
			return null;
		}
		return $(await reachSession(session));
	});
}

// The sign-ins kept so far, to restore; none for a profile never used, or one whose credential
// can't be read any more, as under another encryption key, which the next save replaces: its
// browser starts empty, signed in nowhere.
function keptSignIns(connection: {id: string; credential: string | null}): Snapshot | null {
	if (connection.credential === null) {
		return null;
	}
	const snapshot = decryptSnapshot(connection.credential);
	if (snapshot.isErr()) {
		log.warn('A browser profile’s sign-ins could not be read; its browser starts empty', {connectionId: connection.id, kind: snapshot.error.kind});
		return null;
	}
	return snapshot.value;
}

// The new session's browser with the sign-ins put into it, where there are any.
function restoreInto(backend: BrowserBackend, session: BrowserSessionRow, snapshot: Snapshot | null): Promise<Result<Reached, ApiError>> {
	return Do(async ($) => {
		const {cdpUrl} = $(await backend.reach(session.backendRef));
		if (snapshot !== null) {
			$(await inBrowser(cdpUrl, async (context) => Ok(await restoreSnapshot(context, snapshot))));
		}
		return {session, cdpUrl, started: true};
	});
}

// A new browser for the profile, with its sign-ins restored, empty for one never used; the one
// another request started meanwhile, where one did.
function startBrowser(connection: StoredConnectionRow): Promise<Result<Reached, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackend());
		const id = randomBytes(10).toString('hex');
		const ref = $(await backend.create({tenant: connection.orgId, sessionId: id}));
		const made = await createBrowserSession({id, orgId: connection.orgId, connectionId: connection.id, backendId: backend.id, backendRef: ref});
		if (made.isErr() || made.value === null) {
			// Not kept, or another request started one meanwhile: the browser is not left behind.
			await backend.destroy(ref);
		}
		const session = $(made);
		if (session === null) {
			const other = $(await reachBrowser(connection.id));
			return $(requirePresent(other, ApiErr.conflict('This profile’s browser was opened and closed meanwhile. Try again.')));
		}
		const restored = await restoreInto(backend, session, keptSignIns(connection));
		if (restored.isErr()) {
			await closeQuietly(session);
		}
		return $(restored);
	});
}

// The profile's browser, the one running, or a new one where none does.
function runBrowser(connection: StoredConnectionRow): Promise<Result<Reached, ApiError>> {
	return Do(async ($) => {
		const running = $(await reachBrowser(connection.id));
		if (running !== null) {
			return running;
		}
		return $(await startBrowser(connection));
	});
}

/** What is open in the browser: its tabs as it has them, and the rows of those it still has. */
type Open = {targets: Target[]; tabs: BrowserTabRow[]};

// The browser's tabs and their rows, the rows of tabs it no longer has removed, as one a site or
// the person closed. The rows are read first: a tab's row is recorded only once it is open, so one
// recorded by another call meanwhile is never taken for closed.
function readOpen(session: BrowserSessionRow, browser: Browser): Promise<Result<Open, ApiError>> {
	return Do(async ($) => {
		const rows = $(await listBrowserTabs(session.id));
		const targets = $(await listTargets(browser));
		const live = new Set(targets.map((target) => target.targetId));
		const gone = rows.filter((tab) => !live.has(tab.targetId));
		if (gone.length > 0) {
			$(await deleteBrowserTabs(gone.map((tab) => tab.id)));
		}
		return {targets, tabs: rows.filter((tab) => live.has(tab.targetId))};
	});
}

/** A tab with its page, as Playwright drives it. */
type Shown = {tab: BrowserTabRow; page: Page};

// A tab of no one's yet: on a browser this call just started, the blank one it opens with.
async function firstPage(context: BrowserContext, reached: Reached, open: Open): Promise<{page: Page; targetId: string} | null> {
	const page = context.pages()[0];
	if (!reached.started || page === undefined) {
		return null;
	}
	const targetId = await targetIdOf(context, page);
	if (targetId.isErr() || open.tabs.some((tab) => tab.targetId === targetId.value)) {
		return null;
	}
	return {page, targetId: targetId.value};
}

// A new tab on a blank page, the task's or a member's own; `closed` where the browser's row went
// meanwhile, its last tab closed by another call, so the browser is on its way out: the call starts
// another (againIfClosed).
function openTab(context: BrowserContext, reached: Reached, open: Open, whose: Pick<BrowserTabRow, 'heldByTaskId' | 'openedByUserId' | 'controller'>): Promise<Result<Shown | 'closed', ApiError>> {
	return Do(async ($) => {
		const opened = (await firstPage(context, reached, open)) ?? $(await openPage(context));
		const tab = $(await createBrowserTab({sessionId: reached.session.id, targetId: opened.targetId, ...whose}));
		if (tab === 'closed') {
			return tab;
		}
		if (tab === 'taken') {
			return $(Err(ApiErr.conflict('A tab was opened in this profile’s browser at the same moment. Try again.')));
		}
		return {tab, page: opened.page};
	});
}

const CLOSED_MEANWHILE = 'This profile’s browser was closed as a tab was opened in it. Try again.';

// What `attempt` came to, made once more where the browser closed as it opened a tab, the next
// attempt starting another.
async function againIfClosed<T extends object | null>(attempt: () => Promise<Result<T | 'closed', ApiError>>): Promise<Result<T, ApiError>> {
	const first = await attempt();
	const tried = first.isOk() && first.value === 'closed' ? await attempt() : first;
	return tried.andThen((done) => (done === 'closed' ? Err(ApiErr.conflict(CLOSED_MEANWHILE)) : Ok(done)));
}

// Closes the tabs, with the tabs they opened that no one has, as a popup of a sign-in.
function closeTabTargets(browser: Browser, open: Open, closing: BrowserTabRow[]): Promise<Result<void, ApiError>> {
	const ids = closing.map((tab) => tab.targetId);
	const opened = openedBy(
		open.targets,
		ids,
		open.tabs.map((tab) => tab.targetId),
	);
	return closeTargets(browser, [...ids, ...opened.map((target) => target.targetId)]);
}

// Closes the tabs, with those they opened that no one has, and removes their rows.
function closeTabs(browser: Browser, open: Open, closing: BrowserTabRow[]): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await closeTabTargets(browser, open, closing));
		$(await deleteBrowserTabs(closing.map((tab) => tab.id)));
	});
}

/**
 * Closes the browser where it has no tabs left, as once its last closed; one a tab was recorded in
 * meanwhile is kept. Its row is held while it is looked at and removed, as recording a tab holds
 * it, so no tab is recorded in a browser on its way out: a call opening one then finds it closed
 * and starts another. One that won't close is closed by its service on its own time limit.
 */
function closeIfEmpty(session: BrowserSessionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		if (!$(await deleteBrowserSessionWithoutTabs(session.id))) {
			return;
		}
		const backend = await backendOf(session);
		const closed = backend === null ? Ok(undefined) : await backend.destroy(session.backendRef);
		if (closed.isErr() && closed.error.kind !== 'not_found') {
			log.warn('A browser with no tabs left could not be closed', {sessionId: session.id, ...serializeError(closed.error)});
		}
	});
}

// What the browser holds saved as the connection's credential, with what was kept of origins no
// page is open on, encrypted; the credential saved. The credential is read again just before, so
// what another save kept of origins no page is open on meanwhile is kept too.
function saveSignIns(context: BrowserContext, connectionId: string): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const now = $(await getConnectionWithCredentialById(connectionId));
		const kept = now === null ? null : keptSignIns(now);
		const taken = await Result.wrapAsync(() => takeSnapshot(context, kept));
		const snapshot = $(taken.mapErr((cause) => ApiErr.providerUnreachable(cause, 'The browser could not be reached. Try again in a moment.')));
		const credential = $(encryptSnapshot(snapshot));
		$(await updateConnectionCredential({connectionId, credential}));
		return credential;
	});
}

// Whether the tab is a task's handed over: the people's the profile is shared with to drive, its
// task still holding it.
function isHandedOver(tab: BrowserTabRow): boolean {
	return tab.controller === 'person' && tab.heldByTaskId !== null;
}

// Whether the member may see and drive the tab: one handed over, or their own.
function drivenBy(tab: BrowserTabRow, userId: string): boolean {
	return tab.controller === 'person' && (tab.heldByTaskId !== null || tab.openedByUserId === userId);
}

// The title of the task whose tab it is, none for one a member opened or a task since deleted;
// each task asked for once.
function taskTitle(orgId: string, taskId: string | null, asked: Map<string, string | null>): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => {
		if (taskId === null) {
			return null;
		}
		const known = asked.get(taskId);
		if (known !== undefined) {
			return known;
		}
		const title = $(await getHoldingTask(orgId, taskId))?.title ?? null;
		asked.set(taskId, title);
		return title;
	});
}

// What the members whose own tabs these are are called, by their id; one no longer a member isn't there.
function openersNames(orgId: string, tabs: BrowserTabRow[]): Promise<Result<Map<string, string>, ApiError>> {
	return Do(async ($) => {
		const userIds = new Set(tabs.flatMap((tab) => (tab.openedByUserId === null ? [] : [tab.openedByUserId])));
		const names = $(await listMemberNames([...userIds].map((userId) => ({orgId, userId}))));
		return new Map(names.map((member) => [member.userId, member.name]));
	});
}

/**
 * The tabs open in the connection's browser, as the member is shown them: whose, for which task and
 * why, and where each is; but where another member's own tab is, which is theirs alone.
 */
export function browserView(connectionId: string, userId: string): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const reached = $(await reachBrowser(connectionId));
		if (reached === null) {
			return {tabs: []};
		}
		const {session} = reached;
		return $(
			await inBrowser(reached.cdpUrl, (_context, browser) =>
				Do(async ($$) => {
					const open = $$(await readOpen(session, browser));
					const titles = new Map<string, string | null>();
					const names = $$(await openersNames(session.orgId, open.tabs));
					const tabs: BrowserTabView[] = [];
					for (const tab of open.tabs) {
						const target = open.targets.find((each) => each.targetId === tab.targetId);
						const task = $$(await taskTitle(session.orgId, tab.heldByTaskId, titles));
						const openedBy = tab.openedByUserId === null ? null : {userId: tab.openedByUserId, name: names.get(tab.openedByUserId) ?? null};
						const others = openedBy !== null && openedBy.userId !== userId;
						tabs.push({id: tab.id, controller: tab.controller, task, reason: tab.reason, openedBy, url: others ? '' : (target?.url ?? ''), title: others ? '' : (target?.title ?? '')});
					}
					return {tabs};
				}),
			),
		);
	});
}

/**
 * A tab of the member's own in the profile's browser, on a blank page, for them to sign in to sites
 * in through its live view, with the sign-ins kept so far; the browser started where none runs.
 */
export function openTabForPerson(connection: StoredConnectionRow, userId: string): Promise<Result<BrowserTabView, ApiError>> {
	return againIfClosed(() =>
		Do(async ($) => {
			const reached = $(await runBrowser(connection));
			return $(
				await inBrowser(reached.cdpUrl, (context, browser) =>
					Do(async ($$): Promise<BrowserTabView | 'closed'> => {
						const open = $$(await readOpen(reached.session, browser));
						const shown = $$(await openTab(context, reached, open, {heldByTaskId: null, openedByUserId: userId, controller: 'person'}));
						if (shown === 'closed') {
							return shown;
						}
						const {tab, page} = shown;
						const name = $$(await openersNames(reached.session.orgId, [tab])).get(userId) ?? null;
						return {id: tab.id, controller: tab.controller, task: null, reason: null, openedBy: {userId, name}, url: page.url(), title: ''};
					}),
				),
			);
		}),
	);
}

const TAB_CLOSED = 'The tab was closed.';
const AGENTS_AGAIN = 'The agent has the tab again.';
const ANOTHER_MEMBERS = 'This tab is another member’s own: only they see and use it.';

// A tab the member drives, and where its browser is reached, for its live view.
type PersonsTab = {tab: BrowserTabRow; cdpUrl: string};

// The tab of the browser the member drives, their own or one handed over; none open, an agent's or
// another member's own is not theirs.
function requirePersonsTab(session: BrowserSessionRow, tabId: string, userId: string): Promise<Result<BrowserTabRow, ApiError>> {
	return Do(async ($) => {
		const tab = $(await getBrowserTab(session.id, tabId));
		if (tab === null) {
			return $(Err(ApiErr.conflict(TAB_CLOSED)));
		}
		if (tab.controller !== 'person') {
			return $(Err(ApiErr.conflict(AGENTS_AGAIN)));
		}
		if (!drivenBy(tab, userId)) {
			return $(Err(ApiErr.conflict(ANOTHER_MEMBERS)));
		}
		return tab;
	});
}

/**
 * The tab of the connection's browser the member drives, their own or one handed over, for its live
 * view; conflict where it is closed, an agent's, another member's own, or its browser is gone, whose
 * rows then go too.
 */
export function reachPersonsTab(connectionId: string, tabId: string, userId: string): Promise<Result<PersonsTab, ApiError>> {
	return Do(async ($) => {
		const reached = $(await reachBrowser(connectionId));
		if (reached === null) {
			return $(Err(ApiErr.conflict(TAB_CLOSED)));
		}
		return {tab: $(await requirePersonsTab(reached.session, tabId, userId)), cdpUrl: reached.cdpUrl};
	});
}

/** Why a tab people drive is no longer to be seen by them, closed or an agent's again; null while it is. */
export function noLongerPersons(tab: BrowserTabRow): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => {
		const now = $(await getBrowserTab(tab.sessionId, tab.id));
		if (now === null) {
			return TAB_CLOSED;
		}
		if (now.controller !== 'person') {
			return AGENTS_AGAIN;
		}
		return null;
	});
}

/**
 * The member is done with a tab they drive: what the browser holds of every site's sign-in is saved
 * as the connection's credential, encrypted, since they may just have signed in somewhere; then a
 * tab of their own is closed, and one an agent handed over is the agent's again, open on the page
 * as they left it. The credential saved, answered with.
 */
export function finishPersonsTab(connection: StoredConnectionRow, tabId: string, userId: string): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const reached = $(await reachBrowser(connection.id));
		if (reached === null) {
			return $(Err(ApiErr.conflict('The browser was closed before you were done, so nothing was saved. Open a tab again to sign in; an agent that handed you its tab opens another when it goes on.')));
		}
		const tab = $(await requirePersonsTab(reached.session, tabId, userId));
		const finished = $(
			await inBrowser(reached.cdpUrl, (context, browser) =>
				Do(async ($$): Promise<{credential: string; closed: boolean}> => {
					const open = $$(await readOpen(reached.session, browser));
					if (!open.tabs.some((each) => each.id === tab.id)) {
						const lost = isHandedOver(tab) ? 'The tab closed before you were done; the agent opens another when it goes on.' : 'The tab closed before what it held was saved. Open another to sign in.';
						return $$(Err(ApiErr.conflict(lost)));
					}
					const credential = $$(await saveSignIns(context, connection.id));
					if (isHandedOver(tab)) {
						// Closed meanwhile, as by the sweeper, or given back by another member, it is given back to no one again.
						$$(await handBackBrowserTab(tab.id));
						return {credential, closed: false};
					}
					$$(await closeTabs(browser, open, [tab]));
					return {credential, closed: true};
				}),
			),
		);
		if (finished.closed) {
			$(await closeIfEmpty(reached.session));
		}
		return finished.credential;
	});
}

/**
 * The member closing a tab they drive, their own or one handed over, saving what the browser holds
 * first, as every close does, and the browser once it has no tabs left; a tab closed already is
 * closed. A task's tab its agent is in, or another member's own, is not theirs to close.
 */
export function closePersonsTab(connection: StoredConnectionRow, tabId: string, userId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const reached = $(await reachBrowser(connection.id));
		const tab = reached === null ? null : $(await getBrowserTab(reached.session.id, tabId));
		if (reached === null || tab === null) {
			return;
		}
		if (tab.controller !== 'person') {
			return $(Err(ApiErr.conflict('An agent is using this tab: only tabs of yours, and those handed over, are closed here.')));
		}
		if (!drivenBy(tab, userId)) {
			return $(Err(ApiErr.conflict(ANOTHER_MEMBERS)));
		}
		const closed = $(
			await inBrowser(reached.cdpUrl, (context, browser) =>
				Do(async ($$) => {
					const open = $$(await readOpen(reached.session, browser));
					if (!open.tabs.some((each) => each.id === tab.id)) {
						return false;
					}
					$$(await saveSignIns(context, connection.id));
					$$(await closeTabs(browser, open, [tab]));
					return true;
				}),
			),
		);
		if (closed) {
			$(await closeIfEmpty(reached.session));
		}
	});
}

/** The connection's browser closed, saving nothing, where one is open: the connection deleted. */
export function closeBrowser(connectionId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const session = $(await getBrowserSession(connectionId));
		if (session === null) {
			return;
		}
		$(await closeBrowserSession(session));
	});
}

/**
 * What the browser holds saved as the connection's credential, then the browser closed, every tab
 * of it: as a profile moving to another organization closes it. A browser the backend no longer
 * knows, or one made by a backend this server no longer has, can't be read: its rows just go.
 */
function saveAndClose(session: BrowserSessionRow, connection: StoredConnectionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const backend = await backendOf(session);
		const reached = backend === null ? null : await backend.reach(session.backendRef);
		if (reached === null || (reached.isErr() && reached.error.kind === 'not_found')) {
			$(await closeBrowserSession(session));
			return;
		}
		$(await inBrowser($(reached).cdpUrl, (context) => saveSignIns(context, connection.id)));
		$(await closeBrowserSession(session));
	});
}

/**
 * Closes the connection's browser before it moves to another organization, saving what it holds
 * first; one that won't close is left to close on its own, its rows moving with the connection, so
 * the move goes ahead.
 */
export async function closeBeforeMove(connection: StoredConnectionRow): Promise<void> {
	const session = await getBrowserSession(connection.id);
	if (session.isErr() || session.value === null) {
		return;
	}
	const open = session.value;
	const closed = await saveAndClose(open, connection);
	if (closed.isErr()) {
		log.warn('A browser could not be closed before its connection moved', {sessionId: open.id, ...serializeError(closed.error)});
	}
}

/**
 * Closes the tabs the sweeper found left, those still as it found them, saving what the browser
 * holds first, and the browser once it has none left; one with no tabs, left so a while, is saved
 * and closed too. A tab's row goes only as it was found, and only a tab whose row went is closed,
 * so one used, handed over or given back since is kept. A connection gone has nothing to save
 * into, and a browser made by a backend this server no longer has can't be reached: its rows just
 * go.
 */
export function closeLeftTabs(session: BrowserSessionRow, connection: StoredConnectionRow | null, left: BrowserTabRow[]): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		if (connection === null || (await backendOf(session)) === null) {
			return $(await closeBrowserSession(session));
		}
		const reached = $(await reachSession(session));
		if (reached === null) {
			return;
		}
		$(
			await inBrowser(reached.cdpUrl, (context, browser) =>
				Do(async ($$) => {
					const open = $$(await readOpen(session, browser));
					const asFound = left.filter((was) => open.tabs.some((tab) => was.id === tab.id && was.controller === tab.controller && was.lastUsedAt.getTime() === tab.lastUsedAt.getTime()));
					// Nothing to close in a browser others still use; one with no tabs at all is saved, to be closed.
					if (asFound.length === 0 && open.tabs.length > 0) {
						return;
					}
					$$(await saveSignIns(context, connection.id));
					const gone = $$(await deleteBrowserTabsAsListed(asFound));
					$$(
						await closeTabTargets(
							browser,
							open,
							open.tabs.filter((tab) => gone.includes(tab.id)),
						),
					);
				}),
			),
		);
		$(await closeIfEmpty(session));
	});
}

/** Whether the profile is shared with anyone, so a tab handed over is everyone's it is shared with; a built-in never is. */
export function isShared(connection: Pick<StoredConnectionRow, 'sharedWithEveryone' | 'shares'>): boolean {
	return connection.sharedWithEveryone || connection.shares.length > 0;
}

// The refusal of a task's tools while a tab of its is handed over: the task that handed it over
// named, with whom to and why, so the agent waits for them.
function handedOverError(connection: StoredConnectionRow, session: BrowserSessionRow, tab: BrowserTabRow): Promise<Result<ApiError, ApiError>> {
	return Do(async ($) => {
		const title = $(await taskTitle(session.orgId, tab.heldByTaskId, new Map()));
		const by = title === null ? '' : ` by the task “${title}”`;
		const whom = isShared(connection) ? 'the people this profile is shared with, the person among them' : 'the person';
		const reason = tab.reason ?? '';
		// The reason is the agent's own words: a sentence of its own, ended where it isn't.
		const ended = /[.!?]$/.test(reason) ? reason : `${reason}.`;
		return ApiErr.conflict(
			`This task’s tab in the profile’s browser was handed${by} to ${whom}, asking: “${ended}” Nothing can be done in this task’s tabs until it is given back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
		);
	});
}

// Which of the tabs are the task's: held by it, or by a task above it still under way; each
// holder asked about once.
function heldFor(orgId: string, tabs: BrowserTabRow[], taskId: string): Promise<Result<BrowserTabRow[], ApiError>> {
	return Do(async ($) => {
		const answers = new Map<string, boolean>();
		const held: BrowserTabRow[] = [];
		for (const tab of tabs) {
			const holder = tab.heldByTaskId;
			if (holder === null) {
				continue;
			}
			const known = answers.get(holder);
			const isHeld = known ?? $(await isHeldFor({id: tab.id, orgId, heldByTaskId: holder}, taskId));
			answers.set(holder, isHeld);
			if (isHeld) {
				held.push(tab);
			}
		}
		return held;
	});
}

// The tabs the task's tabs opened that no row has, as a sign-in's popup or a link opening a new
// tab, a page opening them on its own: the task's from now on, each held by the task holding the
// tab that opened it. One another call found first is that call's.
function adoptOpened(session: BrowserSessionRow, open: Open, held: BrowserTabRow[]): Promise<Result<BrowserTabRow[], ApiError>> {
	return Do(async ($) => {
		const holders = new Map(held.map((tab) => [tab.targetId, tab.heldByTaskId]));
		const opened = openedBy(
			open.targets,
			holders.keys(),
			open.tabs.map((tab) => tab.targetId),
		);
		const adopted: BrowserTabRow[] = [];
		for (const target of opened) {
			const holder = holders.get(target.openerId ?? '') ?? null;
			holders.set(target.targetId, holder);
			const tab = $(await createBrowserTab({sessionId: session.id, targetId: target.targetId, heldByTaskId: holder, openedByUserId: null, controller: 'agent'}));
			if (typeof tab !== 'string') {
				adopted.push(tab);
			}
		}
		return adopted;
	});
}

/** The tabs of the profile's browser held for the task, by it or a task above it, as a call of the task finds them, the newest last. */
type TasksTabs = {reached: Reached; context: BrowserContext; browser: Browser; open: Open; held: BrowserTabRow[]};

/**
 * What `use` came to on the task's tabs in the profile's browser; the browser started where
 * `starting` and none runs, null where none runs otherwise. Refused while one of the task's tabs is
 * handed over.
 */
function withTasksTabs<T>(connection: StoredConnectionRow, taskId: string, starting: boolean, use: (tabs: TasksTabs) => Promise<Result<T, ApiError>>): Promise<Result<T | null, ApiError>> {
	return Do(async ($) => {
		const reached = starting ? $(await runBrowser(connection)) : $(await reachBrowser(connection.id));
		if (reached === null) {
			return null;
		}
		const {session} = reached;
		return $(
			await inBrowser(reached.cdpUrl, (context, browser) =>
				Do(async ($$) => {
					const open = $$(await readOpen(session, browser));
					const held = $$(await heldFor(session.orgId, open.tabs, taskId));
					const handed = held.find((tab) => tab.controller === 'person');
					if (handed !== undefined) {
						return $$(Err($$(await handedOverError(connection, session, handed))));
					}
					return $$(await use({reached, context, browser, open, held}));
				}),
			),
		);
	});
}

/** The tab a tool works in, the task's newest, with its page. */
export type TaskTab = Shown;

// What `use` came to in the task's newest tab, with the tabs their pages opened since; `closed`
// where the browser closed as the tab was being opened.
function tryTasksTab<T>(
	connection: StoredConnectionRow,
	taskId: string,
	opening: boolean,
	use: (tab: TaskTab) => Promise<Result<T, ApiError>>,
): Promise<Result<{answer: T} | null | 'closed', ApiError>> {
	return Do(async ($) => {
		const used = $(
			await withTasksTabs(connection, taskId, opening, (tabs) =>
				Do(async ($$): Promise<{answer: T} | null | 'closed'> => {
					const mine = [...tabs.held, ...$$(await adoptOpened(tabs.reached.session, tabs.open, tabs.held))];
					const newest = mine.at(-1);
					if (newest === undefined && !opening) {
						return null;
					}
					const shown = newest === undefined ? $$(await openTasksTab(tabs, taskId)) : $$(await shownTab(tabs.context, newest));
					if (shown === 'closed') {
						return shown;
					}
					$$(await touchBrowserTab(shown.tab.id));
					$$(await touchBrowserSession(tabs.reached.session.id));
					return {answer: $$(await use(shown))};
				}),
			),
		);
		return used ?? null;
	});
}

/**
 * What `use` came to in the task's newest tab of the profile's browser, with the tabs their pages
 * opened since: one opened for it where it has none and `opening`, with the browser started where
 * none runs, or started again where it closed meanwhile; null where it has none otherwise. Refused
 * while one of the task's tabs is handed over.
 */
export function inTasksTab<T>(connection: StoredConnectionRow, taskId: string, opening: boolean, use: (tab: TaskTab) => Promise<Result<T, ApiError>>): Promise<Result<T | null, ApiError>> {
	return Do(async ($) => {
		const used = $(await againIfClosed(() => tryTasksTab(connection, taskId, opening, use)));
		return used === null ? null : used.answer;
	});
}

// A tab for the task, which has none. Where another call of the task opened one at the same moment,
// the first recorded is the task's and this call's is closed, once its page is reached here; till
// then both are kept, the one not used closed as it is left.
function openTasksTab({reached, context, browser, open}: TasksTabs, taskId: string): Promise<Result<Shown | 'closed', ApiError>> {
	return Do(async ($) => {
		const opened = $(await openTab(context, reached, open, {heldByTaskId: taskId, openedByUserId: null, controller: 'agent'}));
		if (opened === 'closed') {
			return opened;
		}
		const first = $(await listBrowserTabs(reached.session.id)).find((tab) => tab.heldByTaskId === taskId);
		const page = first === undefined || first.id === opened.tab.id ? null : await pageOf(context, first.targetId);
		if (first === undefined || page === null) {
			return opened;
		}
		$(await closeTargets(browser, [opened.tab.targetId]));
		$(await deleteBrowserTabs([opened.tab.id]));
		return {tab: first, page};
	});
}

// The tab with its page; one closed since the browser was asked, its row gone too, is to be tried again.
function shownTab(context: BrowserContext, tab: BrowserTabRow): Promise<Result<Shown, ApiError>> {
	return Do(async ($) => {
		const page = await pageOf(context, tab.targetId);
		if (page === null) {
			$(await deleteBrowserTabs([tab.id]));
			return $(Err(ApiErr.conflict('This task’s tab closed just now. Try again.')));
		}
		return {tab, page};
	});
}

/**
 * Records the tab a step in the task's tab opened, as a sign-in's popup, held by the task holding
 * that tab, as the step is done: it is the task's newest, gone on in, even once the tab that opened
 * it closes, after which the browser no longer says what opened it. One another call recorded
 * first is that call's.
 */
export function keepOpened(tab: BrowserTabRow, page: Page): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const targetId = $(await targetIdOf(page.context(), page));
		$(await createBrowserTab({sessionId: tab.sessionId, targetId, heldByTaskId: tab.heldByTaskId, openedByUserId: null, controller: 'agent'}));
	});
}

/**
 * Hands the task's tab over, with why, on the page it is at, to the person, or everyone a shared
 * profile is shared with; the task keeps holding it, and nothing is done in its tabs until one of
 * them gives it back.
 */
export function handOverTab(tab: BrowserTabRow, reason: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const handed = tab.heldByTaskId !== null && $(await handOverBrowserTab(tab.id, tab.heldByTaskId, reason));
		if (!handed) {
			return $(Err(ApiErr.conflict('This task’s tab was closed or handed over meanwhile, so nothing was handed over. Open the page again with browser_open.')));
		}
	});
}

/** What closing a task's tabs came to: how many were closed, and how many it works in that a task above it holds, left to that task. */
export type TasksClose = {closed: number; ofTasksAbove: number};

/**
 * Closes the tabs the task itself holds, with those their pages opened that no one has, saving
 * what the browser holds first, and the browser once it has no tabs left. A sub-task working in a
 * tab of a task above it leaves it to that task.
 */
export function closeForTask(connection: StoredConnectionRow, taskId: string): Promise<Result<TasksClose, ApiError>> {
	return Do(async ($) => {
		const done = $(
			await withTasksTabs(connection, taskId, false, ({reached, context, browser, open, held}) =>
				Do(async ($$) => {
					const own = held.filter((tab) => tab.heldByTaskId === taskId);
					if (own.length > 0) {
						$$(await saveSignIns(context, connection.id));
						$$(await closeTabs(browser, open, own));
					}
					return {session: reached.session, closed: own.length, ofTasksAbove: held.length - own.length};
				}),
			),
		);
		if (done === null) {
			return {closed: 0, ofTasksAbove: 0};
		}
		if (done.closed > 0) {
			$(await closeIfEmpty(done.session));
		}
		return {closed: done.closed, ofTasksAbove: done.ofTasksAbove};
	});
}

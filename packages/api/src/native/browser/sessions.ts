import {randomBytes} from 'node:crypto';

import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, hasExperiment, requirePresent, type Experiment} from '@proxy/utils';
import type {BrowserBackend} from '@proxy/backends/browser/backend';
import {
	createBrowserSession,
	deleteBrowserSession,
	getBrowserSession,
	handBackBrowserSession,
	handOverBrowserSession,
	holdBrowserSession,
	touchBrowserSession,
	type BrowserSessionRow,
} from '@proxy/db/browser-session';
import {updateConnectionCredential} from '@proxy/db/connection';
import {getHoldingTask} from '@proxy/db/task';
import type {BrowserView} from '@proxy/contracts/connections';

import {browserBackend} from '../../backends/backends';
import type {StoredConnectionRow} from '../../connections/managed';
import {log, serializeError} from '../../observability/log';
import {holdForTask} from '../lease';
import {withBrowserContext} from './cdp';
import {currentPage} from './page';
import {decryptSnapshot, encryptSnapshot, restoreSnapshot, takeSnapshot, type Snapshot} from './snapshot';

/**
 * A website connection's browser (schema.prisma BrowserSession), at most one a connection, as the
 * backend runs it and the row records it. Signing in is a session the person drives through its
 * live view: the browser opens on the site, with the sign-in kept so far restored into it, and when
 * the person is done, what the browser holds of the site is saved as the connection's credential
 * and the browser closed. An agent's is one task's at a time (../lease.ts), opened with the sign-in
 * restored, and closed by the agent or once left unused, saving what it holds of the sign-in first,
 * since the site may have renewed it. An agent that reaches a step only the person can do, a
 * sign-in, a code the site asks for or a CAPTCHA, hands its browser to them with why: it is the person's,
 * shown on the connection's page, while the task keeps holding it, until they give it back, saving
 * the sign-in, for the agent to go on from the page as they left it. Every step reaches the browser
 * anew (`reach`), so either api instance serves it.
 */

const NOT_SET_UP = 'Websites are not set up on this server: there is no browser backend.';

/** Whether websites are offered to the holder: the experiment on, and a browser backend here. */
export async function browserOffered(holder: {experiments: Experiment[]}): Promise<boolean> {
	return hasExperiment(holder, 'browser') && (await browserBackend()) !== null;
}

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

/**
 * Closes the session's browser and removes its row; a browser the backend no longer knows is
 * closed already. One made by a backend this server no longer has can't be asked to close: its
 * row goes, and the service that ran it closes it on its own time limit.
 */
export function closeBrowserSession(session: BrowserSessionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const backend = await backendOf(session);
		const closed = backend === null ? Ok(undefined) : await backend.destroy(session.backendRef);
		if (closed.isErr() && closed.error.kind !== 'not_found') {
			return $(closed);
		}
		$(await deleteBrowserSession(session.id));
	});
}

/** Whether the session is an agent's the person has been handed: theirs to drive, its task still holding it. */
export function isHandedOver(session: BrowserSessionRow): boolean {
	return session.controller === 'person' && session.heldByTaskId !== null;
}

// The title of the task holding the session, none for a sign-in or a task since deleted.
function holdingTitle(session: BrowserSessionRow): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => {
		if (session.heldByTaskId === null) {
			return null;
		}
		const task = $(await getHoldingTask(session.orgId, session.heldByTaskId));
		return task?.title ?? null;
	});
}

// What the person is shown of an open session: who drives it, for which task and why; none where its
// browser is gone, as when its service closed it, whose row then goes too.
function viewOf(session: BrowserSessionRow): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackendOf(session));
		const reached = await backend.reach(session.backendRef);
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowserSession(session.id));
			return {session: null};
		}
		$(reached);
		return {session: {controller: session.controller, task: $(await holdingTitle(session)), reason: session.reason}};
	});
}

/** The browser open on the connection, as the person is shown it. */
export function browserView(connectionId: string): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const session = $(await getBrowserSession(connectionId));
		if (session === null) {
			return {session: null};
		}
		return $(await viewOf(session));
	});
}

const BROWSER_CLOSED = 'The browser was closed.';
const AGENTS_AGAIN = 'The agent has the browser again.';

/** The browser the person drives on the connection, and where it is reached, for its live view. */
export type PersonsBrowser = {session: BrowserSessionRow; cdpUrl: string};

/**
 * The browser the person drives on the connection, signing in or handed it, for its live view;
 * conflict where none is open, an agent has it, or its browser is gone, whose row then goes too.
 */
export function reachPersons(connectionId: string): Promise<Result<PersonsBrowser, ApiError>> {
	return Do(async ($) => {
		const session = $(await getBrowserSession(connectionId));
		if (session === null) {
			return $(Err(ApiErr.conflict(BROWSER_CLOSED)));
		}
		if (session.controller !== 'person') {
			return $(Err(ApiErr.conflict(AGENTS_AGAIN)));
		}
		const backend = $(await requireBackendOf(session));
		const reached = await backend.reach(session.backendRef);
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowserSession(session.id));
			return $(Err(ApiErr.conflict(BROWSER_CLOSED)));
		}
		return {session, cdpUrl: $(reached).cdpUrl};
	});
}

/** Why the person's browser is no longer theirs to see, closed or an agent's again; null while it is. */
export function noLongerPersons(session: BrowserSessionRow): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => {
		const now = $(await getBrowserSession(session.connectionId));
		if (now === null || now.id !== session.id) {
			return BROWSER_CLOSED;
		}
		if (now.controller !== 'person') {
			return AGENTS_AGAIN;
		}
		return null;
	});
}

// The sign-in kept so far, to restore; none for a connection never signed in, or one whose
// credential can't be read any more, as under another encryption key, which signing in replaces.
function keptSignIn(connection: StoredConnectionRow): Snapshot | null {
	if (connection.credential === null) {
		return null;
	}
	const snapshot = decryptSnapshot(connection.credential);
	if (snapshot.isErr()) {
		log.warn('A website’s sign-in could not be read; signing in starts afresh', {connectionId: connection.id, kind: snapshot.error.kind});
		return null;
	}
	return snapshot.value;
}

// Opens the site in the browser, with the sign-in kept so far restored first. A site that doesn't
// answer shows as such in the live view, where the person sees it, so going there may fail.
function openSite(cdpUrl: string, site: string, snapshot: Snapshot | null): Promise<Result<void, ApiError>> {
	return withBrowserContext(cdpUrl, async (context) => {
		if (snapshot !== null) {
			await restoreSnapshot(context, snapshot);
		}
		const page = context.pages()[0] ?? (await context.newPage());
		await Result.wrapAsync(() => page.goto(`https://${site}/`, {waitUntil: 'commit'}));
	});
}

// The new session's browser open on the site, with what was kept of its sign-in.
function openSession(backend: BrowserBackend, ref: string, connection: StoredConnectionRow): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {cdpUrl} = $(await backend.reach(ref));
		$(await openSite(cdpUrl, connection.account, keptSignIn(connection)));
		return {session: {controller: 'person' as const, task: null, reason: null}};
	});
}

/**
 * The person signing in to the website: a new browser, open on the site with what was kept of
 * its sign-in, driven by them through its live view; the one open already where it is theirs, as
 * one an agent handed them is, and still running. Conflict while an agent drives it.
 */
export function startSignIn(connection: StoredConnectionRow): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackend());
		const open = $(await getBrowserSession(connection.id));
		if (open !== null && open.controller !== 'person') {
			return $(Err(ApiErr.conflict('An agent is using this website’s browser. Try again once it is done.')));
		}
		const view = open === null ? null : $(await viewOf(open));
		if (view?.session) {
			return view;
		}
		const id = randomBytes(10).toString('hex');
		const ref = $(await backend.create({tenant: connection.orgId, sessionId: id}));
		const made = await createBrowserSession({id, orgId: connection.orgId, connectionId: connection.id, backendId: backend.id, backendRef: ref, controller: 'person'});
		if (made.isErr() || made.value === null) {
			// Not kept, or another request opened one meanwhile: the browser is not left behind.
			await backend.destroy(ref);
		}
		const session = $(made);
		if (session === null) {
			return $(await browserView(connection.id));
		}
		const opened = await openSession(backend, ref, connection);
		if (opened.isErr()) {
			await closeQuietly(session);
		}
		return $(opened);
	});
}

// Closes a session on the way out of something that failed, which is what is reported.
async function closeQuietly(session: BrowserSessionRow): Promise<void> {
	const closed = await closeBrowserSession(session);
	if (closed.isErr()) {
		log.warn('A browser could not be closed', {sessionId: session.id, ...serializeError(closed.error)});
	}
}

// The session the person drives, signing in or handed it; none open, or an agent's, is not theirs.
function requirePersons(connectionId: string): Promise<Result<BrowserSessionRow, ApiError>> {
	return Do(async ($) => {
		const session = $(await getBrowserSession(connectionId));
		if (session === null) {
			return $(Err(ApiErr.conflict('No browser is open any more: it was closed meanwhile.')));
		}
		if (session.controller !== 'person') {
			return $(Err(ApiErr.conflict('An agent has the browser just now, so there is nothing of yours to finish.')));
		}
		return session;
	});
}

/**
 * The person is done with the browser: what it holds of the sign-in is saved as the connection's
 * credential, encrypted, since they may just have signed in, or again; then a sign-in's browser is
 * closed, and one an agent handed them is the agent's again, open on the page as they left it. The
 * credential saved, answered with.
 */
export function finishPersonsTurn(connection: StoredConnectionRow): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const session = $(await requirePersons(connection.id));
		const backend = $(await requireBackendOf(session));
		const reached = await backend.reach(session.backendRef);
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowserSession(session.id));
			const lost = isHandedOver(session) ? 'The browser closed before you were done; the agent opens another when it goes on.' : 'The browser closed before the sign-in was saved. Sign in again.';
			return $(Err(ApiErr.conflict(lost)));
		}
		const kept = keptSignIn(connection);
		const snapshot = $(await withBrowserContext($(reached).cdpUrl, (context) => takeSnapshot(context, kept)));
		const credential = $(encryptSnapshot(snapshot));
		$(await updateConnectionCredential({connectionId: connection.id, credential}));
		if (isHandedOver(session)) {
			// Closed meanwhile, as by the sweeper, it is given back to no one: the agent opens another.
			$(await handBackBrowserSession(session.id));
			return credential;
		}
		// Saved: a browser that won't close now is closed by the sweeper later.
		await closeQuietly(session);
		return credential;
	});
}

/**
 * The person closing the connection's browser, where one is open: a sign-in saving nothing, since
 * they never said they were done; one a task holds, handed to them or the agent's, saving its
 * sign-in first, as the agent's own close does, it having been signed in all along.
 */
export function closeForPerson(connection: StoredConnectionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const session = $(await getBrowserSession(connection.id));
		if (session === null) {
			return;
		}
		if (session.heldByTaskId === null) {
			return $(await closeBrowserSession(session));
		}
		$(await saveAndClose(session, connection));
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
 * The browser's sign-in saved as the connection's credential, with what was kept of origins no page
 * is open on, then the browser closed: an agent's, done with. A browser the backend no longer
 * knows, or one made by a backend this server no longer has, can't be read: its row just goes.
 */
export function saveAndClose(session: BrowserSessionRow, connection: StoredConnectionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const backend = await backendOf(session);
		const reached = backend === null ? null : await backend.reach(session.backendRef);
		if (reached === null || (reached.isErr() && reached.error.kind === 'not_found')) {
			$(await closeBrowserSession(session));
			return;
		}
		const snapshot = $(await withBrowserContext($(reached).cdpUrl, (context) => takeSnapshot(context, keptSignIn(connection))));
		$(await updateConnectionCredential({connectionId: connection.id, credential: $(encryptSnapshot(snapshot))}));
		$(await closeBrowserSession(session));
	});
}

/**
 * Closes the connection's browser before it moves to another organization, one a task holds saving
 * its sign-in first; one that won't close is left to close on its own, its row moving with the
 * connection, so the move goes ahead.
 */
export async function closeBeforeMove(connection: StoredConnectionRow): Promise<void> {
	const session = await getBrowserSession(connection.id);
	if (session.isErr() || session.value === null) {
		return;
	}
	const open = session.value;
	const closed = open.heldByTaskId === null ? await closeBrowserSession(open) : await saveAndClose(open, connection);
	if (closed.isErr()) {
		log.warn('A browser could not be closed before its connection moved', {sessionId: open.id, ...serializeError(closed.error)});
	}
}

/** The browser a tool call works on, held by the call's task, and where it is reached. */
export type AgentBrowser = {session: BrowserSessionRow; cdpUrl: string};

// How long ago `since` was, in words.
function ago(since: Date, now: Date): string {
	const minutes = Math.floor((now.getTime() - since.getTime()) / 60_000);
	if (minutes < 1) {
		return 'just now';
	}
	if (minutes === 1) {
		return 'a minute ago';
	}
	return `${minutes} minutes ago`;
}

// The refusal of an agent's tools while the person has the browser: signing in, or handed it by a
// task, which is named, with when and why, so the agent waits for them.
function personHasIt(session: BrowserSessionRow, site: string, now = new Date()): Promise<Result<ApiError, ApiError>> {
	return Do(async ($) => {
		if (!isHandedOver(session)) {
			return ApiErr.conflict(`The person is signing in to ${site} in its browser just now, so it can’t be used. Try again in a few minutes.`);
		}
		const title = $(await holdingTitle(session));
		const by = title === null ? '' : ` by the task “${title}”`;
		const reason = session.reason ?? '';
		// The reason is the agent's own words: a sentence of its own, ended where it isn't.
		const ended = /[.!?]$/.test(reason) ? reason : `${reason}.`;
		return ApiErr.conflict(
			`The person has the browser on ${site}: it was handed to them${by} ${ago(session.lastUsedAt, now)}, asking: “${ended}” Nothing can be done in it until they give it back. Wait for them to say they are done, then read the page with browser_read and go on from it as they left it.`,
		);
	});
}

// Takes the session for the task, or refuses it, naming the task that has it.
function holdSession(session: BrowserSessionRow, site: string, taskId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		if (session.controller === 'person') {
			return $(Err($(await personHasIt(session, site))));
		}
		const holding = $(await holdForTask(session, taskId, (task, takingOver) => holdBrowserSession(session.id, task, takingOver)));
		if (holding.kind === 'inUse') {
			return $(Err(ApiErr.conflict(`The browser on ${site} is in use by the task “${holding.holder.title}”. Come back once that task is done, or it closes its browser.`)));
		}
		if (holding.kind === 'taken') {
			return $(Err(ApiErr.conflict(`The browser on ${site} was just taken by another task. Try again once it is done.`)));
		}
	});
}

// The open session for the task: taken, reached, and its use noted; null where its browser is
// gone, as when its service closed it, whose row then goes too.
function useSession(session: BrowserSessionRow, site: string, taskId: string): Promise<Result<AgentBrowser | null, ApiError>> {
	return Do(async ($) => {
		$(await holdSession(session, site, taskId));
		const backend = $(await requireBackendOf(session));
		const reached = await backend.reach(session.backendRef);
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowserSession(session.id));
			return null;
		}
		const {cdpUrl} = $(reached);
		$(await touchBrowserSession(session.id));
		return {session, cdpUrl};
	});
}

// The sign-in an agent's browser is opened with: the connection's, which it has to have.
function requireKeptSignIn(connection: StoredConnectionRow): Result<Snapshot, ApiError> {
	if (connection.credential === null) {
		return Err(ApiErr.validationError(`${connection.account} isn’t signed in yet: the person has to sign in to it on its page in Personal Agent Proxy first.`));
	}
	return decryptSnapshot(connection.credential).mapErr(() =>
		ApiErr.validationError(`The sign-in kept for ${connection.account} can’t be read any more: the person has to sign in to it again on its page in Personal Agent Proxy.`),
	);
}

// A new browser for the task, with the connection's sign-in restored; the one another call of
// the task's opened meanwhile, where one did.
function startSession(backend: BrowserBackend, connection: StoredConnectionRow, taskId: string): Promise<Result<AgentBrowser, ApiError>> {
	return Do(async ($) => {
		const snapshot = $(requireKeptSignIn(connection));
		const id = randomBytes(10).toString('hex');
		const ref = $(await backend.create({tenant: connection.orgId, sessionId: id}));
		const made = await createBrowserSession({id, orgId: connection.orgId, connectionId: connection.id, backendId: backend.id, backendRef: ref, controller: 'agent', heldByTaskId: taskId});
		if (made.isErr() || made.value === null) {
			// Not kept, or another request opened one meanwhile: the browser is not left behind.
			await backend.destroy(ref);
		}
		const session = $(made);
		if (session === null) {
			const opened = $(await getBrowserSession(connection.id));
			const other = opened === null ? null : $(await useSession(opened, connection.account, taskId));
			return $(requirePresent(other, ApiErr.conflict(`The browser on ${connection.account} was opened and closed meanwhile. Try again.`)));
		}
		const restored = await restoreInto(backend, session, snapshot);
		if (restored.isErr()) {
			await closeQuietly(session);
		}
		return $(restored);
	});
}

// The new session's browser with the sign-in put into it.
function restoreInto(backend: BrowserBackend, session: BrowserSessionRow, snapshot: Snapshot): Promise<Result<AgentBrowser, ApiError>> {
	return Do(async ($) => {
		const {cdpUrl} = $(await backend.reach(session.backendRef));
		$(await withBrowserContext(cdpUrl, (context) => restoreSnapshot(context, snapshot)));
		return {session, cdpUrl};
	});
}

/**
 * The connection's browser for the task: the one open, where the task, or a task it is part of,
 * holds it or may take it over; a new one, with the sign-in restored, where none is open. Refused
 * while the person signs in, or another task under way holds it.
 */
export function openForTask(connection: StoredConnectionRow, taskId: string): Promise<Result<AgentBrowser, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackend());
		const open = $(await getBrowserSession(connection.id));
		const used = open === null ? null : $(await useSession(open, connection.account, taskId));
		if (used !== null) {
			return used;
		}
		return $(await startSession(backend, connection, taskId));
	});
}

/** The browser open on the connection for the task, as `openForTask` takes it; null where none is open. */
export function openedForTask(connection: StoredConnectionRow, taskId: string): Promise<Result<AgentBrowser | null, ApiError>> {
	return Do(async ($) => {
		const open = $(await getBrowserSession(connection.id));
		if (open === null) {
			return null;
		}
		return $(await useSession(open, connection.account, taskId));
	});
}

/**
 * Hands the task's browser to the person, with why, on the page it is at, brought to the front so
 * the live view shows it; the task keeps holding it, so no other takes it while it is theirs.
 */
export function handOver(connection: StoredConnectionRow, opened: AgentBrowser, reason: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await withBrowserContext(opened.cdpUrl, async (context) => (await currentPage(context)).bringToFront()));
		// Read again for the task holding it now, which taking it may just have made the caller's.
		const now = $(await getBrowserSession(connection.id));
		const handed = now !== null && now.id === opened.session.id && now.heldByTaskId !== null && $(await handOverBrowserSession(now.id, now.heldByTaskId, reason));
		if (!handed) {
			return $(Err(ApiErr.conflict(`The browser on ${connection.account} was closed or taken meanwhile, so nothing was handed over. Open the page again with browser_open.`)));
		}
	});
}

/** Closes the connection's browser for the task, saving its sign-in first; `Ok(false)` where none was open. */
export function closeForTask(connection: StoredConnectionRow, taskId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const open = $(await getBrowserSession(connection.id));
		if (open === null) {
			return false;
		}
		$(await holdSession(open, connection.account, taskId));
		$(await saveAndClose(open, connection));
		return true;
	});
}

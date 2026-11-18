import {randomBytes} from 'node:crypto';

import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, hasExperiment, requirePresent, type Experiment} from '@proxy/utils';
import type {BrowserBackend} from '@proxy/backends/browser/backend';
import {createBrowserSession, deleteBrowserSession, getBrowserSession, holdBrowserSession, touchBrowserSession, type BrowserSessionRow} from '@proxy/db/browser-session';
import {updateConnectionCredential} from '@proxy/db/connection';
import type {BrowserView} from '@proxy/contracts/connections';

import {browserBackend} from '../../backends/backends';
import type {StoredConnectionRow} from '../../connections/managed';
import {log, serializeError} from '../../observability/log';
import {holdForTask} from '../lease';
import {withBrowserContext} from './cdp';
import {decryptSnapshot, encryptSnapshot, restoreSnapshot, takeSnapshot, type Snapshot} from './snapshot';

/**
 * A website connection's browser (schema.prisma BrowserSession), at most one a connection, as the
 * backend runs it and the row records it. Signing in is a session the person drives through its
 * live view: the browser opens on the site, with the sign-in kept so far restored into it, and when
 * the person is done, what the browser holds of the site is saved as the connection's credential
 * and the browser closed. An agent's is one task's at a time (../lease.ts), opened with the sign-in
 * restored, and closed by the agent or once left unused, saving what it holds of the sign-in first,
 * since the site may have renewed it. Every step reaches the browser anew (`reach`), so either api
 * instance serves it.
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

// What the person is shown of an open session: who drives it, and its live view; none where its
// browser is gone, as when its service closed it, whose row then goes too.
function viewOf(session: BrowserSessionRow): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const backend = $(await requireBackendOf(session));
		const reached = await backend.reach(session.backendRef);
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowserSession(session.id));
			return {session: null};
		}
		return {session: {controller: session.controller, liveViewUrl: $(reached).liveViewUrl}};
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
		const {cdpUrl, liveViewUrl} = $(await backend.reach(ref));
		$(await openSite(cdpUrl, connection.account, keptSignIn(connection)));
		return {session: {controller: 'person' as const, liveViewUrl}};
	});
}

/**
 * The person signing in to the website: a new browser, open on the site with what was kept of
 * its sign-in, driven by them through its live view; the one open already where it is theirs and
 * still running. Conflict while an agent drives it.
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

// The session the person is signing in with; none open, or an agent's, is no sign-in.
function requireSignIn(connectionId: string): Promise<Result<BrowserSessionRow, ApiError>> {
	return Do(async ($) => {
		const session = $(await getBrowserSession(connectionId));
		if (session === null || session.controller !== 'person') {
			return $(Err(ApiErr.conflict('No sign-in is under way: start one with Sign in.')));
		}
		return session;
	});
}

/**
 * The person is done signing in: what the browser holds is saved as the connection's credential,
 * encrypted, and the browser closed. The credential saved, answered with.
 */
export function finishSignIn(connection: StoredConnectionRow): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const session = $(await requireSignIn(connection.id));
		const backend = $(await requireBackendOf(session));
		const reached = await backend.reach(session.backendRef);
		if (reached.isErr() && reached.error.kind === 'not_found') {
			$(await deleteBrowserSession(session.id));
			return $(Err(ApiErr.conflict('The browser closed before the sign-in was saved. Sign in again.')));
		}
		const kept = keptSignIn(connection);
		const snapshot = $(await withBrowserContext($(reached).cdpUrl, (context) => takeSnapshot(context, kept)));
		const credential = $(encryptSnapshot(snapshot));
		$(await updateConnectionCredential({connectionId: connection.id, credential}));
		// Saved: a browser that won't close now is closed by the sweeper later.
		await closeQuietly(session);
		return credential;
	});
}

/** The connection's browser closed, saving nothing, where one is open: the person stopping signing in, or the connection deleted. */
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
 * Closes the connection's browser before it moves to another organization, an agent's saving its
 * sign-in first; one that won't close is left to close on its own, its row moving with the
 * connection, so the move goes ahead.
 */
export async function closeBeforeMove(connection: StoredConnectionRow): Promise<void> {
	const session = await getBrowserSession(connection.id);
	if (session.isErr() || session.value === null) {
		return;
	}
	const open = session.value;
	const closed = open.controller === 'agent' ? await saveAndClose(open, connection) : await closeBrowserSession(open);
	if (closed.isErr()) {
		log.warn('A browser could not be closed before its connection moved', {sessionId: open.id, ...serializeError(closed.error)});
	}
}

/** The browser a tool call works on, held by the call's task, and where it is reached. */
export type AgentBrowser = {session: BrowserSessionRow; cdpUrl: string};

// The refusal of an agent's tools while the person has the browser.
function personHasIt(site: string): ApiError {
	return ApiErr.conflict(`The person is signing in to ${site} in its browser just now, so it can’t be used. Try again in a few minutes.`);
}

// Takes the session for the task, or refuses it, naming the task that has it.
function holdSession(session: BrowserSessionRow, site: string, taskId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		if (session.controller === 'person') {
			return $(Err(personHasIt(site)));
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

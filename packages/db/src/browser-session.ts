import type {BrowserController} from '@prisma/client';
import type {Result} from 'ts-results-es';

import {type ApiError, Do, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * Browser sessions (schema.prisma BrowserSession): the browser open on a website's connection, at
 * most one a connection, kept as its backend's ref and who drives it. The api's native/browser
 * module reads and writes them; opening one is fenced on the connection having none, so two
 * requests opening one at once never both keep a browser. An agent's is held by one task at a time,
 * as a sandbox is, and taking it is fenced on the task it was held by; handed to the person, it
 * stays that task's until they give it back.
 */

export type BrowserSessionRow = {
	id: string;
	orgId: string;
	connectionId: string;
	backendId: string;
	backendRef: string;
	heldByTaskId: string | null;
	heldAt: Date | null;
	controller: BrowserController;
	reason: string | null;
	lastUsedAt: Date;
	createdAt: Date;
};

const browserSessionSelect = {
	id: true,
	orgId: true,
	connectionId: true,
	backendId: true,
	backendRef: true,
	heldByTaskId: true,
	heldAt: true,
	controller: true,
	reason: true,
	lastUsedAt: true,
	createdAt: true,
} as const;

/** The connection's session, `Ok(null)` for none. */
export function getBrowserSession(
	connectionId: string,
): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return wrapDb(() =>
		db.browserSession.findUnique({where: {connectionId}, select: browserSessionSelect}),
	);
}

/**
 * The session's row, with the browser the backend made for it under the id it was given, and an
 * agent's held by its task from the start; `Ok(null)` where the connection has one already, opened
 * by another request meanwhile.
 */
export function createBrowserSession(data: {
	id: string;
	orgId: string;
	connectionId: string;
	backendId: string;
	backendRef: string;
	controller: BrowserController;
	heldByTaskId?: string;
}): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return Do(async ($) => {
		const held = data.heldByTaskId === undefined ? {} : {heldAt: new Date()};
		const {count} = $(
			await wrapDb(() =>
				db.browserSession.createMany({data: {...data, ...held}, skipDuplicates: true}),
			),
		);
		if (count === 0) {
			return null;
		}
		return $(await getBrowserSession(data.connectionId));
	});
}

/**
 * Takes an agent's session for a task: where no task holds it, or `takingOver` names the task it
 * was held by, which has ended; `Ok(false)` where another took it meanwhile, or the person has it.
 * One handed to the person is never taken, however long its task has ended: it waits for them.
 */
export function holdBrowserSession(
	sessionId: string,
	taskId: string,
	takingOver: string | null,
): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const {count} = $(
			await wrapDb(() =>
				db.browserSession.updateMany({
					where: {id: sessionId, controller: 'agent', heldByTaskId: takingOver},
					data: {heldByTaskId: taskId, heldAt: new Date(), lastUsedAt: new Date()},
				}),
			),
		);
		return count > 0;
	});
}

/**
 * Hands an agent's session to the person, with why, the task holding it keeping it, so no other
 * task takes it meanwhile; `Ok(false)` where it is no longer that task's agent's session.
 */
export function handOverBrowserSession(
	sessionId: string,
	taskId: string,
	reason: string,
): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const {count} = $(
			await wrapDb(() =>
				db.browserSession.updateMany({
					where: {id: sessionId, controller: 'agent', heldByTaskId: taskId},
					data: {controller: 'person', reason, lastUsedAt: new Date()},
				}),
			),
		);
		return count > 0;
	});
}

/**
 * Gives a session handed to the person back to the agent, to the task that still holds it, its
 * use noted as now; `Ok(false)` where it is no longer one handed over, closed or given back meanwhile.
 */
export function handBackBrowserSession(sessionId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const {count} = $(
			await wrapDb(() =>
				db.browserSession.updateMany({
					where: {id: sessionId, controller: 'person', heldByTaskId: {not: null}},
					data: {controller: 'agent', reason: null, lastUsedAt: new Date()},
				}),
			),
		);
		return count > 0;
	});
}

/** Notes a use of the session, for the sweeper. */
export function touchBrowserSession(sessionId: string): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserSession.updateMany({where: {id: sessionId}, data: {lastUsedAt: new Date()}});
	});
}

/** Removes the session's row; `Ok(false)` where it was gone already, closed by another request. */
export function deleteBrowserSession(sessionId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const {count} = $(await wrapDb(() => db.browserSession.deleteMany({where: {id: sessionId}})));
		return count > 0;
	});
}

/** The sessions `controller` drives with nothing done in them since `before`, oldest first, for the sweeper. */
export function listIdleBrowserSessions(
	controller: BrowserController,
	before: Date,
	limit: number,
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() =>
		db.browserSession.findMany({
			where: {controller, lastUsedAt: {lt: before}},
			select: browserSessionSelect,
			orderBy: {lastUsedAt: 'asc'},
			take: limit,
		}),
	);
}

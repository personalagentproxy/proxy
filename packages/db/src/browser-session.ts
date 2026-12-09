import type {BrowserController} from '@prisma/client';
import type {Result} from 'ts-results-es';

import {type ApiError, Do, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * Browser sessions and their tabs (schema.prisma BrowserSession, BrowserTab): the browser open on
 * a browser profile, at most one a profile, kept as its backend's ref, and its tabs, each a task's
 * or a member's own, by the id the browser gives it. The api's native/browser module reads and
 * writes them. There are no foreign keys: a tab's row is recorded, and a browser's removed as its
 * last tab closed, each holding the browser's row while it does, so a tab is never recorded in a
 * browser on its way out, nor a browser removed as a tab is recorded in it. Opening a browser is
 * fenced on the connection having none, so two requests opening one at once never both keep one;
 * recording a tab, on its browser having no row for it, so a tab two calls find at once is one's.
 * Handing a task's tab over is fenced on the task it is held by, and giving it back on its
 * being handed over, so a tab closed or given back meanwhile is neither; the sweeper removes a tab
 * only as it listed it, so one used since is kept.
 */

export type BrowserSessionRow = {
	id: string;
	orgId: string;
	connectionId: string;
	backendId: string;
	backendRef: string;
	lastUsedAt: Date;
	createdAt: Date;
};

export type BrowserTabRow = {
	id: string;
	sessionId: string;
	targetId: string;
	heldByTaskId: string | null;
	// The member whose own tab it is; null for a task's.
	openedByUserId: string | null;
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
	lastUsedAt: true,
	createdAt: true,
} as const;

const browserTabSelect = {
	id: true,
	sessionId: true,
	targetId: true,
	heldByTaskId: true,
	openedByUserId: true,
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
 * The session's row, with the browser the backend made for it under the id it was given;
 * `Ok(null)` where the connection has one already, opened by another request meanwhile.
 */
export function createBrowserSession(data: {
	id: string;
	orgId: string;
	connectionId: string;
	backendId: string;
	backendRef: string;
}): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return Do(async ($) => {
		const {count} = $(
			await wrapDb(() => db.browserSession.createMany({data, skipDuplicates: true})),
		);
		if (count === 0) {
			return null;
		}
		return $(await getBrowserSession(data.connectionId));
	});
}

/** Notes a use of the session, for the sweeper. */
export function touchBrowserSession(sessionId: string): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserSession.updateMany({where: {id: sessionId}, data: {lastUsedAt: new Date()}});
	});
}

/**
 * Removes the session's row and its tabs'; `Ok(false)` where it was gone already, closed by
 * another request.
 */
export function deleteBrowserSession(sessionId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const [, {count}] = $(
			await wrapDb(() =>
				db.$transaction([
					db.browserTab.deleteMany({where: {sessionId}}),
					db.browserSession.deleteMany({where: {id: sessionId}}),
				]),
			),
		);
		return count > 0;
	});
}

/**
 * Removes the session's row where it has no tabs, as its browser closes once its last tab did,
 * holding it as it looks, as a tab being recorded in it does; `Ok(false)` where it was gone
 * already, or a tab was recorded in it meanwhile, which keeps it.
 */
export function deleteBrowserSessionWithoutTabs(
	sessionId: string,
): Promise<Result<boolean, ApiError>> {
	return wrapDb(() =>
		db.$transaction(async (tx) => {
			const held = await tx.$queryRaw<
				Array<{id: string}>
			>`SELECT "id" FROM "BrowserSession" WHERE "id" = ${sessionId} FOR UPDATE`;
			if (held.length === 0) {
				return false;
			}
			if ((await tx.browserTab.count({where: {sessionId}})) > 0) {
				return false;
			}
			await tx.browserSession.deleteMany({where: {id: sessionId}});
			return true;
		}),
	);
}

/** The sessions with no tabs and nothing done in them since `before`, oldest first, for the sweeper. */
export function listBrowserSessionsWithoutTabs(
	before: Date,
	limit: number,
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() =>
		db.browserSession.findMany({
			where: {lastUsedAt: {lt: before}, tabs: {none: {}}},
			select: browserSessionSelect,
			orderBy: {lastUsedAt: 'asc'},
			take: limit,
		}),
	);
}

/** The sessions of the ids, for the sweeper to close tabs of. */
export function listBrowserSessionsByIds(
	sessionIds: string[],
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() =>
		db.browserSession.findMany({where: {id: {in: sessionIds}}, select: browserSessionSelect}),
	);
}

/** The session's tabs, the first opened first. */
export function listBrowserTabs(sessionId: string): Promise<Result<BrowserTabRow[], ApiError>> {
	return wrapDb(() =>
		db.browserTab.findMany({
			where: {sessionId},
			select: browserTabSelect,
			orderBy: [{createdAt: 'asc'}, {id: 'asc'}],
		}),
	);
}

/** The tab of the session by its id, `Ok(null)` for none. */
export function getBrowserTab(
	sessionId: string,
	tabId: string,
): Promise<Result<BrowserTabRow | null, ApiError>> {
	return wrapDb(() =>
		db.browserTab.findFirst({where: {id: tabId, sessionId}, select: browserTabSelect}),
	);
}

/**
 * What came of recording a tab: its row; `taken` where the browser's tab has one already, recorded
 * by another request meanwhile; `closed` where the browser's row is gone, its last tab closed
 * meanwhile, so the browser is on its way out.
 */
export type RecordedTab = BrowserTabRow | 'taken' | 'closed';

/**
 * The row of a tab of the session's browser, a task's or a member's own, recorded holding the
 * browser's row, so it is never removed meanwhile.
 */
export function createBrowserTab(data: {
	sessionId: string;
	targetId: string;
	heldByTaskId: string | null;
	openedByUserId: string | null;
	controller: BrowserController;
}): Promise<Result<RecordedTab, ApiError>> {
	return wrapDb(() =>
		db.$transaction(async (tx): Promise<RecordedTab> => {
			const held = await tx.$queryRaw<
				Array<{id: string}>
			>`SELECT "id" FROM "BrowserSession" WHERE "id" = ${data.sessionId} FOR UPDATE`;
			if (held.length === 0) {
				return 'closed';
			}
			const {count} = await tx.browserTab.createMany({data, skipDuplicates: true});
			if (count === 0) {
				return 'taken';
			}
			return tx.browserTab.findUniqueOrThrow({
				where: {sessionId_targetId: {sessionId: data.sessionId, targetId: data.targetId}},
				select: browserTabSelect,
			});
		}),
	);
}

/**
 * Hands a task's tab over to people, the person or everyone the profile is shared with, with why,
 * the task holding it keeping it; `Ok(false)` where it is no longer that task's agent's tab, closed
 * or handed over meanwhile.
 */
export function handOverBrowserTab(
	tabId: string,
	taskId: string,
	reason: string,
): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const {count} = $(
			await wrapDb(() =>
				db.browserTab.updateMany({
					where: {id: tabId, controller: 'agent', heldByTaskId: taskId},
					data: {controller: 'person', reason, lastUsedAt: new Date()},
				}),
			),
		);
		return count > 0;
	});
}

/**
 * Gives a tab handed over back to the task that holds it, its use noted as now;
 * `Ok(false)` where it is no longer one handed over, closed or given back meanwhile.
 */
export function handBackBrowserTab(tabId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const {count} = $(
			await wrapDb(() =>
				db.browserTab.updateMany({
					where: {id: tabId, controller: 'person', heldByTaskId: {not: null}},
					data: {controller: 'agent', reason: null, lastUsedAt: new Date()},
				}),
			),
		);
		return count > 0;
	});
}

/** Notes a use of the tab, for the sweeper: an agent's step in it, or the person's input in its live view. */
export function touchBrowserTab(tabId: string): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserTab.updateMany({where: {id: tabId}, data: {lastUsedAt: new Date()}});
	});
}

/** Removes the tabs' rows, those gone already left gone. */
export function deleteBrowserTabs(tabIds: string[]): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserTab.deleteMany({where: {id: {in: tabIds}}});
	});
}

/**
 * Removes the rows of the tabs the sweeper listed, each only as it was listed, driven by the same
 * one and used last when it was; the ids of those removed, the rest used, handed over or given back
 * since, or gone.
 */
export function deleteBrowserTabsAsListed(
	listed: Array<Pick<BrowserTabRow, 'id' | 'controller' | 'lastUsedAt'>>,
): Promise<Result<string[], ApiError>> {
	return Do(async ($) => {
		if (listed.length === 0) {
			return [];
		}
		const deleted = $(
			await wrapDb(() =>
				db.$transaction(
					listed.map(({id, controller, lastUsedAt}) =>
						db.browserTab.deleteMany({where: {id, controller, lastUsedAt}}),
					),
				),
			),
		);
		return listed.filter((_tab, index) => (deleted[index]?.count ?? 0) > 0).map(({id}) => id);
	});
}

/** The tabs `controller` drives with nothing done in them since `before`, oldest first, for the sweeper. */
export function listIdleBrowserTabs(
	controller: BrowserController,
	before: Date,
	limit: number,
): Promise<Result<BrowserTabRow[], ApiError>> {
	return wrapDb(() =>
		db.browserTab.findMany({
			where: {controller, lastUsedAt: {lt: before}},
			select: browserTabSelect,
			orderBy: {lastUsedAt: 'asc'},
			take: limit,
		}),
	);
}

/**
 * The agents' tabs whose task was finished, for the sweeper: a finished task's tabs are never
 * taken up again, the next task opening its own. Handed over, they wait for the people they were handed to.
 */
export function listBrowserTabsOfFinishedTasks(
	limit: number,
): Promise<Result<BrowserTabRow[], ApiError>> {
	return Do(async ($) => {
		const held = $(
			await wrapDb(() =>
				db.browserTab.findMany({
					where: {controller: 'agent', heldByTaskId: {not: null}},
					select: {heldByTaskId: true},
					distinct: ['heldByTaskId'],
				}),
			),
		);
		const taskIds = held.flatMap(({heldByTaskId}) => (heldByTaskId === null ? [] : [heldByTaskId]));
		if (taskIds.length === 0) {
			return [];
		}
		const finished = $(
			await wrapDb(() =>
				db.agentTask.findMany({
					where: {id: {in: taskIds}, finishedAt: {not: null}},
					select: {id: true},
				}),
			),
		);
		if (finished.length === 0) {
			return [];
		}
		return $(
			await wrapDb(() =>
				db.browserTab.findMany({
					where: {controller: 'agent', heldByTaskId: {in: finished.map(({id}) => id)}},
					select: browserTabSelect,
					orderBy: {lastUsedAt: 'asc'},
					take: limit,
				}),
			),
		);
	});
}

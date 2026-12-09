import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

import {Prisma, type BrowserSession} from '@prisma/client';
import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * The browsers of browser profiles (schema.prisma BrowserSession): each a task's own, or one the
 * person opened, kept as its backend's ref and the tab it browses in. Each is changed on its own,
 * by conditional writes, so none waits for another; only starting a task's browser holds a lock
 * (`withBrowserLock`), so calls of one task at once start one. The profile's sign-ins, its
 * connection's credential, are swapped as a whole (`swapProfileCredential`), so saves at once
 * never lose one another's.
 */

export type BrowserSessionRow = BrowserSession;

export type NewBrowserSession = Pick<
	BrowserSessionRow,
	| 'id'
	| 'orgId'
	| 'connectionId'
	| 'taskId'
	| 'controller'
	| 'backendId'
	| 'backendRef'
	| 'targetId'
	| 'synced'
>;

/**
 * Since when the sweeper counts what is unused as left: a browser an agent drives, and one the
 * person does (their own, or one handed over).
 */
export type LeftSince = {agents: Date; persons: Date};

/** Which browsers a delete takes: any; only one the person drives; or only one left as `since` says. */
export type DeleteIf = {kind: 'any'} | {kind: 'person'} | {kind: 'left'; since: LeftSince};

// Whether the browser `s` is left: an agent's unused a while, or whose task is finished, never
// taken up again; one the person drives unused for longer.
function leftBrowser(since: LeftSince): Prisma.Sql {
	return Prisma.sql`((s."controller" = 'agent' AND (s."lastUsedAt" < ${since.agents}
			OR EXISTS (SELECT 1 FROM "AgentTask" k WHERE k."id" = s."taskId" AND k."finishedAt" IS NOT NULL)))
		OR (s."controller" = 'person' AND s."lastUsedAt" < ${since.persons}))`;
}

/** The task's own browser of the profile, `Ok(null)` for none. */
export function getTaskBrowser(
	connectionId: string,
	taskId: string,
): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return wrapDb(() => db.browserSession.findFirst({where: {connectionId, taskId}}));
}

/** The profile's browser by its id, `Ok(null)` for none. */
export function getBrowser(
	connectionId: string,
	browserId: string,
): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return wrapDb(() => db.browserSession.findFirst({where: {id: browserId, connectionId}}));
}

/** The profile's browsers, the first opened first. */
export function listBrowsers(connectionId: string): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() =>
		db.browserSession.findMany({
			where: {connectionId},
			orderBy: [{createdAt: 'asc'}, {id: 'asc'}],
		}),
	);
}

/** The row of a browser the backend made, once it is ready. */
export function createBrowser(
	data: NewBrowserSession,
): Promise<Result<BrowserSessionRow, ApiError>> {
	return wrapDb(() => db.browserSession.create({data}));
}

function deleteCondition(only: DeleteIf): Prisma.Sql {
	if (only.kind === 'left') {
		return leftBrowser(only.since);
	}
	if (only.kind === 'person') {
		return Prisma.sql`s."controller" = 'person'`;
	}
	return Prisma.sql`TRUE`;
}

/** Deletes the browser's row where `only` says; whether it did. */
export function deleteBrowser(
	browserId: string,
	only: DeleteIf,
): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const deleted = $(
			await wrapDb(
				() =>
					db.$executeRaw`DELETE FROM "BrowserSession" s WHERE s."id" = ${browserId} AND ${deleteCondition(only)}`,
			),
		);
		return deleted > 0;
	});
}

/** Hands the task's browser to the person, with why; `Ok(false)` where it is not that task's agent's. */
export function handOverBrowser(
	browserId: string,
	taskId: string,
	reason: string,
): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, controller: 'agent', taskId},
			data: {controller: 'person', reason, lastUsedAt: new Date()},
		}),
	);
}

/** Gives a browser handed over back to its task's agent; `Ok(false)` where it is not one handed over. */
export function handBackBrowser(browserId: string): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, controller: 'person', taskId: {not: null}},
			data: {controller: 'agent', reason: null, lastUsedAt: new Date()},
		}),
	);
}

/** Notes a use of the browser, for the sweeper: an agent's step in it, or the person's input in its live view. */
export function touchBrowser(browserId: string): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserSession.updateMany({where: {id: browserId}, data: {lastUsedAt: new Date()}});
	});
}

/** Notes the tab the browser browses in now, as a sign-in's popup a click opened. */
export function setBrowserTab(
	browserId: string,
	targetId: string,
): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserSession.updateMany({where: {id: browserId}, data: {targetId}});
	});
}

/** Notes the sign-ins the browser and the profile agree on, as it saved them. */
export function setBrowserSynced(
	browserId: string,
	synced: string,
): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserSession.updateMany({where: {id: browserId}, data: {synced}});
	});
}

/** The profile's credential, what was saved of its sign-ins; null for none. */
export function getProfileCredential(
	connectionId: string,
): Promise<Result<string | null, ApiError>> {
	return wrapDb(async () => {
		const row = await db.connection.findUnique({
			where: {id: connectionId},
			select: {credential: true},
		});
		return row?.credential ?? null;
	});
}

/** Saves the profile's credential where it is still `from`; `Ok(false)` where another save came first. */
export function swapProfileCredential(
	connectionId: string,
	from: string | null,
	to: string,
): Promise<Result<boolean, ApiError>> {
	return changed(
		db.connection.updateMany({
			where: {id: connectionId, credential: from},
			data: {credential: to, credentialRejectedAt: null},
		}),
	);
}

function changed(update: Promise<{count: number}>): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => $(await wrapDb(() => update)).count > 0);
}

// How long starting a browser holds its lock at most, longer than the longest start, each of whose
// steps over the network gives up on its own: making a browser and reaching it (30 s each),
// connecting (15 s), restoring (30 s), disconnecting (10 s), and on failure closing it (30 s),
// under 3 minutes. A lock whose holder died lapses then.
const LEASE = Prisma.raw(`interval '5 minutes'`);
// The database's time, in UTC as Prisma keeps DateTime: one clock for every instance.
const NOW = Prisma.raw(`(now() AT TIME ZONE 'UTC')`);
// How long a start waits for the lock another holds before the browser is said to be busy.
const WAIT_MS = 30_000;

// Takes the lock for `holder` where no one holds it, or whoever did let it lapse.
function takeLock(key: string, holder: string): Promise<Result<boolean, ApiError>> {
	return wrapDb(async () => {
		const taken = await db.$queryRaw<Array<{holder: string}>>`
			INSERT INTO "BrowserLock" ("key", "holder", "heldUntil") VALUES (${key}, ${holder}, ${NOW} + ${LEASE})
			ON CONFLICT ("key") DO UPDATE SET "holder" = EXCLUDED."holder", "heldUntil" = EXCLUDED."heldUntil"
			WHERE "BrowserLock"."heldUntil" < ${NOW}
			RETURNING "holder"`;
		return taken.length > 0;
	});
}

/**
 * What `use` came to holding the lock `key`, so what it guards is done one after the other: waited
 * for up to half a minute, then refused as busy; released however `use` ends. Nothing of the
 * database is held meanwhile, so `use` reaches a browser over the network (LEASE).
 */
export function withBrowserLock<T>(
	key: string,
	use: () => Promise<Result<T, ApiError>>,
): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const holder = randomUUID();
		const giveUpAt = Date.now() + WAIT_MS;
		let pause = 25;
		while (!$(await takeLock(key, holder))) {
			if (Date.now() > giveUpAt) {
				return $(Err(ApiErr.conflict('The browser is busy. Try again in a moment.')));
			}
			await sleep(pause);
			pause = Math.min(pause * 2, 1_000);
		}
		// Only this holder's lock is let go, so one another took after it lapsed is left alone.
		const release = async () => {
			await wrapDb(() => db.browserLock.deleteMany({where: {key, holder}}));
		};
		return $(await Promise.resolve().then(use).finally(release));
	});
}

/** The browsers left as `since` says, the oldest first, for the sweeper. */
export function listBrowsersToSweep(
	since: LeftSince,
	limit: number,
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(
		() => db.$queryRaw<BrowserSessionRow[]>`
			SELECT s.* FROM "BrowserSession" s WHERE ${leftBrowser(since)}
			ORDER BY s."lastUsedAt" LIMIT ${limit}`,
	);
}

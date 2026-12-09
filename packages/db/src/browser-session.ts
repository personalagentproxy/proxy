import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

import {Prisma, type BrowserSession, type BrowserTab} from '@prisma/client';
import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * A browser profile's browser and its tabs (schema.prisma BrowserSession, BrowserTab): the browser
 * open on the profile, at most one, kept as its backend's ref, and its tabs, each a task's or the
 * person's own, by the id the browser gives it. The api's native/browser module reads them as they
 * are, and changes what the browser is, starting or closing it, opening, closing or handing over a
 * tab, holding the profile's lease (`withProfileLock`), one change at a time.
 */

export type BrowserSessionRow = BrowserSession;

export type BrowserTabRow = BrowserTab;

export type NewBrowserTab = Pick<BrowserTabRow, 'targetId' | 'heldByTaskId' | 'controller'>;

/**
 * Since when the sweeper counts what is unused as left: an agent's tab, a person's tab (their own
 * or one handed over), and a browser with no tabs at all.
 */
export type LeftSince = {agentsTab: Date; personsTab: Date; emptyBrowser: Date};

const firstOpenedFirst = [
	{createdAt: 'asc'},
	{id: 'asc'},
] satisfies Prisma.BrowserTabOrderByWithRelationInput[];

// Whether the tab `t` is left: an agent's unused a while, or whose task is finished, never taken up
// again; a person's unused for longer.
function leftTab(since: LeftSince): Prisma.Sql {
	return Prisma.sql`((t."controller" = 'agent' AND (t."lastUsedAt" < ${since.agentsTab}
			OR EXISTS (SELECT 1 FROM "AgentTask" k WHERE k."id" = t."heldByTaskId" AND k."finishedAt" IS NOT NULL)))
		OR (t."controller" = 'person' AND t."lastUsedAt" < ${since.personsTab}))`;
}

/** The profile's browser's rows, read and written as they are. */
export function profileRows(connectionId: string) {
	return {
		/** The profile's browser, `Ok(null)` for none. */
		session: () => wrapDb(() => db.browserSession.findUnique({where: {connectionId}})),
		/** The row of the browser the backend made under the id given. */
		startSession: (data: Omit<BrowserSessionRow, 'connectionId' | 'createdAt'>) =>
			wrapDb(() => db.browserSession.create({data: {...data, connectionId}})),
		/** Removes the browser's row and its tabs'. */
		endSession: (sessionId: string) =>
			wrapDb(async () => {
				await db.browserTab.deleteMany({where: {sessionId}});
				await db.browserSession.deleteMany({where: {id: sessionId}});
			}),
		/** The browser's tabs, the first opened first. */
		tabs: (sessionId: string) =>
			wrapDb(() => db.browserTab.findMany({where: {sessionId}, orderBy: firstOpenedFirst})),
		/** The tab of the profile's browser by its id, `Ok(null)` for none. */
		tab: (tabId: string) =>
			wrapDb(() => db.browserTab.findFirst({where: {id: tabId, session: {connectionId}}})),
		/**
		 * The rows of the tabs, recorded where they had none, the first opened first; none where the
		 * browser's row is gone.
		 */
		recordTabs: (sessionId: string, tabs: NewBrowserTab[]) =>
			wrapDb(async () => {
				if ((await db.browserSession.count({where: {id: sessionId}})) === 0) {
					return [];
				}
				const data = tabs.map((tab) => ({...tab, sessionId}));
				await db.browserTab.createMany({data, skipDuplicates: true});
				return db.browserTab.findMany({
					where: {sessionId, targetId: {in: tabs.map((tab) => tab.targetId)}},
					orderBy: firstOpenedFirst,
				});
			}),
		/**
		 * Deletes the tabs' rows, with `since` only those still left as it says, as one used since
		 * isn't; the ids of those deleted.
		 */
		deleteTabs: (tabIds: string[], since?: LeftSince) =>
			wrapDb(async () => {
				if (tabIds.length === 0) {
					return [];
				}
				const left = since === undefined ? Prisma.sql`TRUE` : leftTab(since);
				const deleted = await db.$queryRaw<Array<{id: string}>>`DELETE FROM "BrowserTab" t
					WHERE t."id" IN (${Prisma.join(tabIds)}) AND ${left} RETURNING t."id"`;
				return deleted.map(({id}) => id);
			}),
		/** Hands the task's tab to people, with why; `Ok(false)` where it is not that task's agent's. */
		handOver: (tabId: string, taskId: string, reason: string) =>
			changed(
				db.browserTab.updateMany({
					where: {id: tabId, controller: 'agent', heldByTaskId: taskId},
					data: {controller: 'person', reason, lastUsedAt: new Date()},
				}),
			),
		/** Gives a tab handed over back to its task's agent; `Ok(false)` where it is not one handed over. */
		handBack: (tabId: string) =>
			changed(
				db.browserTab.updateMany({
					where: {id: tabId, controller: 'person', heldByTaskId: {not: null}},
					data: {controller: 'agent', reason: null, lastUsedAt: new Date()},
				}),
			),
		/** The profile's credential, what was saved of its sign-ins; null for none. */
		credential: () =>
			wrapDb(async () => {
				const row = await db.connection.findUnique({
					where: {id: connectionId},
					select: {credential: true},
				});
				return row?.credential ?? null;
			}),
		saveCredential: (credential: string) =>
			wrapDb(async () => {
				await db.connection.updateMany({
					where: {id: connectionId},
					data: {credential, credentialRejectedAt: null},
				});
			}),
	};
}

function changed(update: Promise<{count: number}>): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => $(await wrapDb(() => update)).count > 0);
}

/** A profile's browser's rows. */
export type ProfileRows = ReturnType<typeof profileRows>;

// How long a change to a profile's browser holds its lease at most, longer than the longest, each of
// whose steps over the network gives up on its own: starting a browser, reaching one gone, making
// another and reaching it (30 s each), connecting (15 s), restoring (30 s), disconnecting (10 s), and
// on failure closing it (30 s), under 3 minutes. A lease whose holder died lapses then.
const LEASE = Prisma.raw(`interval '5 minutes'`);
// The database's time, in UTC as Prisma keeps DateTime: one clock for every instance.
const NOW = Prisma.raw(`(now() AT TIME ZONE 'UTC')`);
// How long a change waits for the lease another holds before the browser is said to be busy.
const WAIT_MS = 30_000;

// Takes the profile's lease for `holder` where no one holds it, or whoever did let it lapse.
function takeLease(connectionId: string, holder: string): Promise<Result<boolean, ApiError>> {
	return wrapDb(async () => {
		const taken = await db.$queryRaw<Array<{holder: string}>>`
			INSERT INTO "BrowserProfileLock" ("connectionId", "holder", "heldUntil") VALUES (${connectionId}, ${holder}, ${NOW} + ${LEASE})
			ON CONFLICT ("connectionId") DO UPDATE SET "holder" = EXCLUDED."holder", "heldUntil" = EXCLUDED."heldUntil"
			WHERE "BrowserProfileLock"."heldUntil" < ${NOW}
			RETURNING "holder"`;
		return taken.length > 0;
	});
}

/**
 * What `use` came to holding the profile's lease, so changes to its browser are made one after the
 * other: waited for up to half a minute, then refused as busy; released however `use` ends, or
 * sooner where `use` lets go of it with `release`, done changing the browser but not with what it
 * does in it. Nothing of the database is held meanwhile, so `use` reaches the browser over the
 * network (LEASE).
 */
export function withProfileLock<T>(
	connectionId: string,
	use: (rows: ProfileRows, release: () => Promise<void>) => Promise<Result<T, ApiError>>,
): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const holder = randomUUID();
		const giveUpAt = Date.now() + WAIT_MS;
		let pause = 25;
		while (!$(await takeLease(connectionId, holder))) {
			if (Date.now() > giveUpAt) {
				return $(Err(ApiErr.conflict('The browser is busy. Try again in a moment.')));
			}
			await sleep(pause);
			pause = Math.min(pause * 2, 1_000);
		}
		// Only this holder's lease is let go, so letting go again after another took it changes nothing.
		const release = async () => {
			await wrapDb(() => db.browserProfileLock.deleteMany({where: {connectionId, holder}}));
		};
		return $(
			await Promise.resolve()
				.then(() => use(profileRows(connectionId), release))
				.finally(release),
		);
	});
}

/** Notes a use of the tab, for the sweeper: an agent's step in it, or the person's input in its live view. */
export function touchBrowserTab(tabId: string): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserTab.updateMany({where: {id: tabId}, data: {lastUsedAt: new Date()}});
	});
}

/**
 * The connections whose browser has tabs left, or has had none since it opened before
 * `since.emptyBrowser`, the oldest browser first, for the sweeper.
 */
export function listProfilesToSweep(
	since: LeftSince,
	limit: number,
): Promise<Result<string[], ApiError>> {
	return wrapDb(async () => {
		const found = await db.$queryRaw<Array<{connectionId: string}>>`
			SELECT s."connectionId" FROM "BrowserSession" s
			WHERE EXISTS (SELECT 1 FROM "BrowserTab" t WHERE t."sessionId" = s."id" AND ${leftTab(since)})
				OR (s."createdAt" < ${since.emptyBrowser} AND NOT EXISTS (SELECT 1 FROM "BrowserTab" t WHERE t."sessionId" = s."id"))
			ORDER BY s."createdAt" LIMIT ${limit}`;
		return found.map(({connectionId}) => connectionId);
	});
}

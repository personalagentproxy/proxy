import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

import {
	Prisma,
	type BrowserController,
	type BrowserSession,
	type BrowserState,
} from '@prisma/client';
import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * The tabs of browser profiles (schema.prisma BrowserSession), each in a browser of its own: an
 * agent's, or one the person opened. Each is changed on its own, by conditional writes, so none
 * waits for another; only opening an asleep one's browser again holds a lock (`withBrowserLock`),
 * so uses of it at once open one. The profile's sign-ins, its connection's credential, are swapped
 * as a whole (`swapProfileCredential`), so saves at once never lose one another's.
 */

export type BrowserSessionRow = BrowserSession;

/** What a running tab's row has beside the rest: its browser's backend, its ref there, and its tab in it. */
export type RunningBrowser = {backendId: string; backendRef: string; targetId: string};

/** A tab whose browser runs. */
export type RunningBrowserRow = BrowserSessionRow & RunningBrowser & {state: 'running'};

/** Whether the tab's browser runs, so its backend's ref and its tab are there. */
export function isRunning(browser: BrowserSessionRow): browser is RunningBrowserRow {
	return (
		browser.state === 'running' &&
		browser.backendId !== null &&
		browser.backendRef !== null &&
		browser.targetId !== null
	);
}

/**
 * The computer of the profile's owner a tab's browser reaches the web through, where the profile
 * browsed from their computer as the browser started (schema.prisma BrowserSession); none for one
 * going out through the backend's network.
 */
export type EgressDevice = Partial<Pick<BrowserSessionRow, 'egressDeviceId' | 'egressDeviceName'>>;

export type NewBrowserSession = Pick<
	BrowserSessionRow,
	'id' | 'orgId' | 'connectionId' | 'agentId' | 'taskId' | 'threadId' | 'controller' | 'synced'
> &
	RunningBrowser &
	EgressDevice;

/** Where a tab is: its page's address and title. */
export type TabAt = {url: string; title: string};

/**
 * Which tabs a delete takes: any, or only one driven by whom, in the state, or in the browser, it
 * says; a running one by its browser, so a close never takes a tab another use just opened again.
 */
export type DeleteIf = {controller?: BrowserController; state?: BrowserState; backendRef?: string};

/**
 * Which tab a sleep takes: the running one still in the browser `backendRef`, so a sleep never
 * takes one opened again meanwhile, its new browser left running; and, as the sweeper's, only one
 * unused since `since`.
 */
export type SleepIf = {backendRef: string; since?: Date};

/** The profile's tab by its id, `Ok(null)` for none. */
export function getBrowser(
	connectionId: string,
	browserId: string,
): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return wrapDb(() => db.browserSession.findFirst({where: {id: browserId, connectionId}}));
}

/** The agent's tabs, of any profile, for closing as it is deleted. */
export function listAgentsBrowsers(
	agentId: string,
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() => db.browserSession.findMany({where: {agentId}}));
}

/** The profile's tabs, the first opened first. */
export function listBrowsers(connectionId: string): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() =>
		db.browserSession.findMany({
			where: {connectionId},
			orderBy: [{createdAt: 'asc'}, {id: 'asc'}],
		}),
	);
}

/**
 * The tabs the built-in agent opened working in the member's chat, by the chat or one of its
 * sub-agents, of the member's own profiles alone, the first opened first: what the chat shows.
 */
export function listChatsBrowsers(
	chatId: string,
	userId: string,
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(async () => {
		const threads = await db.agentThread.findMany({
			where: {userId, OR: [{id: chatId, subAgentOfId: null}, {subAgentOfId: chatId}]},
			select: {id: true},
		});
		if (threads.length === 0) {
			return [];
		}
		return db.browserSession.findMany({
			where: {
				threadId: {in: threads.map((thread) => thread.id)},
				connection: {ownerUserId: userId},
			},
			orderBy: [{createdAt: 'asc'}, {id: 'asc'}],
		});
	});
}

/** The row of a tab whose browser the backend made, once it is ready. */
export function createBrowser(
	data: NewBrowserSession,
): Promise<Result<BrowserSessionRow, ApiError>> {
	return wrapDb(() => db.browserSession.create({data}));
}

/**
 * Deletes the tab's row where `only` says: what it had as it was deleted, what the agent asked and
 * the thread waiting on it, read in the delete itself, so one that began waiting while the tab was
 * being closed is told too; `Ok(null)` where nothing was deleted.
 */
export function deleteBrowser(
	browserId: string,
	only: DeleteIf,
): Promise<Result<HandedBack | null, ApiError>> {
	return wrapDb(async () => {
		const [was] = await db.$queryRaw<HandedBack[]>`
			DELETE FROM "BrowserSession"
			WHERE "id" = ${browserId}
			${only.controller === undefined ? Prisma.empty : Prisma.sql`AND "controller" = ${only.controller}::"BrowserController"`}
			${only.state === undefined ? Prisma.empty : Prisma.sql`AND "state" = ${only.state}::"BrowserState"`}
			${only.backendRef === undefined ? Prisma.empty : Prisma.sql`AND "backendRef" = ${only.backendRef}`}
			RETURNING "reason", "wakeThreadId"`;
		return was ?? null;
	});
}

/** Deletes the tabs asleep and unused since `since`; how many. */
export function deleteBrowsersAsleepSince(since: Date): Promise<Result<number, ApiError>> {
	return Do(async ($) => {
		const deleted = $(
			await wrapDb(() =>
				db.browserSession.deleteMany({where: {state: 'asleep', lastUsedAt: {lt: since}}}),
			),
		);
		return deleted.count;
	});
}

/**
 * Puts the running tab to sleep where `only` says, at the page it was at: its browser no longer
 * its, to be closed; whether it did. When it was last used stays, for how long it has slept.
 */
export function sleepBrowser(
	browserId: string,
	only: SleepIf,
	at: TabAt,
): Promise<Result<boolean, ApiError>> {
	const unused = only.since === undefined ? {} : {lastUsedAt: {lt: only.since}};
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, state: 'running', backendRef: only.backendRef, ...unused},
			data: {
				state: 'asleep',
				backendId: null,
				backendRef: null,
				targetId: null,
				egressDeviceId: null,
				egressDeviceName: null,
				...at,
			},
		}),
	);
}

/**
 * The asleep tab running again in the browser just opened for it, unread by its agent; `Ok(false)`
 * where it isn't asleep any more, or is gone.
 */
export function wakeBrowser(
	browserId: string,
	running: RunningBrowser & Pick<BrowserSessionRow, 'synced'> & EgressDevice,
): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, state: 'asleep'},
			data: {
				...running,
				egressDeviceId: running.egressDeviceId ?? null,
				egressDeviceName: running.egressDeviceName ?? null,
				state: 'running',
				unread: true,
				lastUsedAt: new Date(),
			},
		}),
	);
}

/**
 * Hands the agent's tab to the person, with why, noting the thread `wakeThreadId` to wake as they
 * give it back, none for an agent with no thread here; `Ok(false)` where it is not that agent's to
 * hand over.
 */
export function handOverBrowser(
	browserId: string,
	agentId: string,
	reason: string,
	wakeThreadId: string | null,
): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, controller: 'agent', agentId},
			data: {controller: 'person', reason, wakeThreadId, lastUsedAt: new Date()},
		}),
	);
}

/**
 * The agent's tab taken by the person, at once: theirs to drive, as one handed over is, but with no
 * reason, as the agent asked nothing, and no thread waiting on it yet; `Ok(false)` where it is not
 * an agent's driving it any more.
 */
export function takeBrowser(browserId: string): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, controller: 'agent', agentId: {not: null}},
			data: {controller: 'person', reason: null, wakeThreadId: null, lastUsedAt: new Date()},
		}),
	);
}

/**
 * Notes the thread whose call on the agent's tab was refused while the person has it, to wake as
 * they give it back, where none waits on it yet: the first stopped, or the one that handed it over,
 * is the one woken. Whether `threadId` is the one woken now; `Ok(false)` where another is, or the
 * tab is not the person's any more.
 */
export function waitOnBrowser(
	browserId: string,
	threadId: string,
): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {
				id: browserId,
				controller: 'person',
				agentId: {not: null},
				OR: [{wakeThreadId: null}, {wakeThreadId: threadId}],
			},
			data: {wakeThreadId: threadId},
		}),
	);
}

/** What an agent's tab given back or closed had, as the person had it: what the agent asked, none for one they took, and the thread waiting on it, none for none. */
export type HandedBack = Pick<BrowserSessionRow, 'reason' | 'wakeThreadId'>;

/**
 * Gives an agent's tab the person has, handed over or taken, back to its agent, unread by it, as the
 * person may have changed its page, with no thread waiting on it any more: what it had, for the
 * thread to be told; `Ok(null)` where it is not one of those. Given back twice at once, as from two
 * windows, one gets what it had and the other null, so the thread is told once.
 */
export function handBackBrowser(browserId: string): Promise<Result<HandedBack | null, ApiError>> {
	return wrapDb(async () => {
		// What it had is read under the row's lock, in the update that clears it: a write's RETURNING
		// has only what it wrote.
		const [was] = await db.$queryRaw<HandedBack[]>`
			UPDATE "BrowserSession" AS b
			SET "controller" = 'agent', "reason" = NULL, "wakeThreadId" = NULL, "unread" = true, "lastUsedAt" = ${NOW}
			FROM (
				SELECT "id", "reason", "wakeThreadId" FROM "BrowserSession"
				WHERE "id" = ${browserId} AND "controller" = 'person' AND "agentId" IS NOT NULL
				FOR UPDATE
			) AS was
			WHERE b."id" = was."id"
			RETURNING was."reason", was."wakeThreadId"`;
		return was ?? null;
	});
}

/**
 * Notes a use of the tab, for the sweeper: an agent's step in it, or the person's input in its live
 * view; and, where known, the page it is at.
 */
export function touchBrowser(browserId: string, at?: TabAt): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserSession.updateMany({
			where: {id: browserId},
			data: {lastUsedAt: new Date(), ...at},
		});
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

/** Notes whether the tab was opened again since its agent last read its page. */
export function setBrowserUnread(
	browserId: string,
	unread: boolean,
): Promise<Result<void, ApiError>> {
	return wrapDb(async () => {
		await db.browserSession.updateMany({where: {id: browserId}, data: {unread}});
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

/** Whether the profile's browsers browse from its owner's computer (schema.prisma Connection). */
export function getBrowseFromComputer(connectionId: string): Promise<Result<boolean, ApiError>> {
	return wrapDb(async () => {
		const row = await db.connection.findUnique({
			where: {id: connectionId},
			select: {browseFromComputer: true},
		});
		return row?.browseFromComputer ?? false;
	});
}

/** Sets whether the profile's browsers started from now on browse from its owner's computer. */
export function setBrowseFromComputer(
	connectionId: string,
	on: boolean,
): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(
			await wrapDb(() =>
				db.connection.update({where: {id: connectionId}, data: {browseFromComputer: on}}),
			),
		);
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

// How long opening a tab's browser again holds its lock at most, longer than the longest open, each
// of whose steps over the network gives up on its own: making a browser and reaching it (30 s
// each), connecting (15 s), restoring (30 s), going back to its page (30 s), disconnecting (10 s),
// and on failure closing it (30 s), under 4 minutes. A lock whose holder died lapses then.
const LEASE = Prisma.raw(`interval '5 minutes'`);
// The database's time, in UTC as Prisma keeps DateTime: one clock for every instance.
const NOW = Prisma.raw(`(now() AT TIME ZONE 'UTC')`);
// How long an open waits for the lock another holds before the browser is said to be busy.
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

/** The running tabs unused since `since`, the longest unused first, for the sweeper to put to sleep. */
export function listBrowsersToSleep(
	since: Date,
	limit: number,
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() =>
		db.browserSession.findMany({
			where: {state: 'running', lastUsedAt: {lt: since}},
			orderBy: {lastUsedAt: 'asc'},
			take: limit,
		}),
	);
}

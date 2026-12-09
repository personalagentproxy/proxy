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

export type NewBrowserSession = Pick<
	BrowserSessionRow,
	'id' | 'orgId' | 'connectionId' | 'agentId' | 'taskId' | 'controller' | 'synced'
> &
	RunningBrowser;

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

/** The row of a tab whose browser the backend made, once it is ready. */
export function createBrowser(
	data: NewBrowserSession,
): Promise<Result<BrowserSessionRow, ApiError>> {
	return wrapDb(() => db.browserSession.create({data}));
}

/** Deletes the tab's row where `only` says; whether it did. */
export function deleteBrowser(
	browserId: string,
	only: DeleteIf,
): Promise<Result<boolean, ApiError>> {
	return changed(db.browserSession.deleteMany({where: {id: browserId, ...only}}));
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
			data: {state: 'asleep', backendId: null, backendRef: null, targetId: null, ...at},
		}),
	);
}

/**
 * The asleep tab running again in the browser just opened for it, unread by its agent; `Ok(false)`
 * where it isn't asleep any more, or is gone.
 */
export function wakeBrowser(
	browserId: string,
	running: RunningBrowser & Pick<BrowserSessionRow, 'synced'>,
): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, state: 'asleep'},
			data: {...running, state: 'running', unread: true, lastUsedAt: new Date()},
		}),
	);
}

/** Hands the agent's tab to the person, with why; `Ok(false)` where it is not that agent's to hand over. */
export function handOverBrowser(
	browserId: string,
	agentId: string,
	reason: string,
): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, controller: 'agent', agentId},
			data: {controller: 'person', reason, lastUsedAt: new Date()},
		}),
	);
}

/**
 * The agent's tab taken by the person, at once: theirs to drive, as one handed over is, but with no
 * reason, as the agent asked nothing; `Ok(false)` where it is not an agent's driving it any more.
 */
export function takeBrowser(browserId: string): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, controller: 'agent', agentId: {not: null}},
			data: {controller: 'person', reason: null, lastUsedAt: new Date()},
		}),
	);
}

/**
 * Gives an agent's tab the person has, handed over or taken, back to its agent, unread by it, as the
 * person may have changed its page; `Ok(false)` where it is not one of those.
 */
export function handBackBrowser(browserId: string): Promise<Result<boolean, ApiError>> {
	return changed(
		db.browserSession.updateMany({
			where: {id: browserId, controller: 'person', agentId: {not: null}},
			data: {controller: 'agent', reason: null, unread: true, lastUsedAt: new Date()},
		}),
	);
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

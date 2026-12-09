import type {BrowserContext, CDPSession, Page} from 'playwright-core';
import {Result} from 'ts-results-es';
import {z} from 'zod';

import type {ApiError} from '@proxy/utils';

import {encryptSecret} from '../../utils/secret-crypto';
import {readStoredJson} from '../../utils/stored-json';
import {bounded} from './cdp';

/**
 * What is kept of a browser profile's sign-ins, encrypted as its credential: the browser's cookies,
 * httpOnly and partitioned ones included, and each origin's localStorage (not IndexedDB nor
 * sessionStorage), restored into each new browser and saved from it. localStorage is read for the
 * open pages' origins, since Playwright's storage state knows no origin on a fresh connection. Each of a
 * profile's browsers saves only what it changed since it and the profile last agreed
 * (`mergeSignIns`), so browsers saving one after the other never undo one another: a sign-in made
 * in one, or a sign-out, stays whatever another saves after it.
 */

const cookieSchema = z.object({
	name: z.string(),
	value: z.string(),
	domain: z.string(),
	path: z.string(),
	// Seconds since the epoch; -1 for a cookie that lasts as long as the browser.
	expires: z.number(),
	httpOnly: z.boolean(),
	secure: z.boolean(),
	sameSite: z.enum(['Strict', 'Lax', 'None']),
	// The top-level site a cookie set in a frame of another site is kept for (CHIPS).
	partitionKey: z.string().optional(),
});

const originSchema = z.object({origin: z.string(), localStorage: z.array(z.object({name: z.string(), value: z.string()}))});

const snapshotSchema = z.object({cookies: z.array(cookieSchema), origins: z.array(originSchema)});

export type Snapshot = z.infer<typeof snapshotSchema>;

type StoredOrigin = z.infer<typeof originSchema>;

// What a page restoring localStorage is answered with, for every request: the origin's own page
// is never loaded, so none of its scripts run, and nothing is asked of the site.
const BLANK_PAGE = {status: 200, contentType: 'text/html', body: '<!doctype html><title></title>'};

// The origin's localStorage as the browser holds it for the page, asked of the browser over CDP,
// so no script runs in the page, where one watching who reads its storage would see ours. Each
// given up on in time, and the session let go of however the read went.
async function storageOf(page: Page, origin: string): Promise<Result<StoredOrigin['localStorage'], Error>> {
	const cdp = await Result.wrapAsync<CDPSession, Error>(() => bounded(page.context().newCDPSession(page)));
	if (cdp.isErr()) {
		return cdp;
	}
	const ask = () => bounded(cdp.value.send('DOMStorage.getDOMStorageItems', {storageId: {securityOrigin: origin, isLocalStorage: true}}));
	const read = await Result.wrapAsync<Awaited<ReturnType<typeof ask>>, Error>(ask);
	await Result.wrapAsync(() => bounded(cdp.value.detach()));
	return read.map(({entries}) => entries.flatMap(([name, value]) => (name === undefined ? [] : [{name, value: value ?? ''}])));
}

// The page's own origin's localStorage; none for a page not on the web, or one that can't be read
// just now, as one in the middle of going somewhere.
async function readOrigin(page: Page): Promise<StoredOrigin | null> {
	const url = URL.canParse(page.url()) ? new URL(page.url()) : null;
	if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
		return null;
	}
	const items = await storageOf(page, url.origin);
	return items.isOk() ? {origin: url.origin, localStorage: items.value} : null;
}

/**
 * The browser's sign-ins as they are now: every cookie it has, and the localStorage of each origin
 * a page is open on, the last page read winning; nothing of other origins, which it can't read.
 */
export async function takeSnapshot(context: BrowserContext): Promise<Snapshot> {
	const cookies = await bounded(context.cookies());
	const read = (await Promise.all(context.pages().map(readOrigin))).filter((origin) => origin !== null);
	return {cookies, origins: [...new Map(read.map((origin) => [origin.origin, origin])).values()]};
}

/** No sign-ins at all, as a profile never used has. */
export const NO_SIGN_INS: Snapshot = {cookies: [], origins: []};

type Cookie = Snapshot['cookies'][number];

// What a browser keeps one cookie of: a name, on a domain and path, in a partition.
function cookieKey(cookie: Cookie): string {
	return JSON.stringify([cookie.name, cookie.domain, cookie.path, cookie.partitionKey ?? '']);
}

function sameCookie(one: Cookie, other: Cookie): boolean {
	return one.value === other.value && one.expires === other.expires && one.httpOnly === other.httpOnly && one.secure === other.secure && one.sameSite === other.sameSite;
}

// `stored`, with what changed from `base` to `now` put in: what was added or changed set, what went
// removed, the rest as stored.
function withChanges<T>(stored: Map<string, T>, base: Map<string, T>, now: Map<string, T>, same: (one: T, other: T) => boolean): Map<string, T> {
	const result = new Map(stored);
	for (const key of base.keys()) {
		if (!now.has(key)) {
			result.delete(key);
		}
	}
	for (const [key, value] of now) {
		const was = base.get(key);
		if (was === undefined || !same(was, value)) {
			result.set(key, value);
		}
	}
	return result;
}

function itemsOf(snapshot: Snapshot, origin: string): Map<string, string> {
	const items = snapshot.origins.find((each) => each.origin === origin)?.localStorage ?? [];
	return new Map(items.map(({name, value}) => [name, value]));
}

/**
 * The profile's sign-ins `stored`, with what a browser changed of them since it and the profile last
 * agreed (`base`) to what it holds `now`, cookie by cookie and item by item, a later save winning
 * where two changed one; what it didn't change is left as stored, as another browser may have saved
 * it meanwhile. Origins it read no localStorage of, no page being open on them, are as stored; a
 * cookie expired by `at` (ms) goes.
 */
export function mergeSignIns(stored: Snapshot, base: Snapshot, now: Snapshot, at = Date.now()): Snapshot {
	const byKey = (snapshot: Snapshot) => new Map(snapshot.cookies.map((cookie) => [cookieKey(cookie), cookie]));
	const cookies = [...withChanges(byKey(stored), byKey(base), byKey(now), sameCookie).values()].filter((cookie) => cookie.expires === -1 || cookie.expires * 1000 > at);
	const origins = new Map(stored.origins.map(({origin}) => [origin, itemsOf(stored, origin)]));
	for (const {origin} of now.origins) {
		origins.set(
			origin,
			withChanges(itemsOf(stored, origin), itemsOf(base, origin), itemsOf(now, origin), (one, other) => one === other),
		);
	}
	return {
		cookies,
		origins: [...origins].filter(([, items]) => items.size > 0).map(([origin, items]) => ({origin, localStorage: [...items].map(([name, value]) => ({name, value}))})),
	};
}

/** What a browser and the profile agree on once it saved `now`: all it holds, and what it knew before of origins it didn't read. */
export function rebase(base: Snapshot, now: Snapshot): Snapshot {
	const read = new Set(now.origins.map(({origin}) => origin));
	return {cookies: now.cookies, origins: [...now.origins, ...base.origins.filter(({origin}) => !read.has(origin))]};
}

/**
 * Puts a snapshot into the browser: its cookies, and each origin's localStorage, set from a page on
 * the origin that loads nothing of the site's, as Playwright's own restore does, and closed after;
 * given up on after half a minute.
 */
export function restoreSnapshot(context: BrowserContext, snapshot: Snapshot): Promise<void> {
	return bounded(restoreInto(context, snapshot), 30_000);
}

async function restoreInto(context: BrowserContext, snapshot: Snapshot): Promise<void> {
	await context.addCookies(snapshot.cookies);
	const stored = snapshot.origins.filter((origin) => origin.localStorage.length > 0);
	if (stored.length === 0) {
		return;
	}
	const page = await context.newPage();
	await page.route('**/*', (route) => route.fulfill(BLANK_PAGE));
	for (const {origin, localStorage} of stored) {
		await page.goto(origin);
		await page.evaluate((entries) => {
			for (const {name, value} of entries) {
				window.localStorage.setItem(name, value);
			}
		}, localStorage);
	}
	await page.close();
}

/** The snapshot as a connection's credential: encrypted JSON. */
export function encryptSnapshot(snapshot: Snapshot): Result<string, ApiError> {
	return encryptSecret(JSON.stringify(snapshot));
}

/** A connection's credential as the snapshot it holds. */
export function decryptSnapshot(credential: string): Result<Snapshot, ApiError> {
	return readStoredJson(credential, snapshotSchema);
}

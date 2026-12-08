import type {BrowserContext, Page} from 'playwright-core';
import {Result} from 'ts-results-es';
import {z} from 'zod';

import type {ApiError} from '@proxy/utils';

import {encryptSecret} from '../../utils/secret-crypto';
import {readStoredJson} from '../../utils/stored-json';

/**
 * What is kept of a browser profile's sign-ins: the browser's cookies, httpOnly and partitioned
 * ones included, and each origin's localStorage. It is the profile's credential, encrypted, read
 * from a browser as it closes, whoever has it, or as the person gives one back to an agent, and
 * restored into each new browser of the profile. IndexedDB and sessionStorage are not kept.
 *
 * localStorage is read from the browser's open pages, each its own origin's, rather than from
 * Playwright's storage state: on a connection just made, as each use of the browser is, that knows
 * no origin at all, the pages having been opened before it connected. An origin no page is open
 * on is not read, so what was kept of it before, restored into this browser and seen by no one
 * since, is kept again.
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

const snapshotSchema = z.object({
	cookies: z.array(cookieSchema),
	origins: z.array(originSchema),
});

export type Snapshot = z.infer<typeof snapshotSchema>;

type StoredOrigin = z.infer<typeof originSchema>;

// What a page restoring localStorage is answered with, for every request: the origin's own page
// is never loaded, so none of its scripts run, and nothing is asked of the site.
const BLANK_PAGE = {status: 200, contentType: 'text/html', body: '<!doctype html><title></title>'};

// The origin of a page on the web; none for one that isn't, such as a blank page.
function webOrigin(url: string): string | null {
	if (!URL.canParse(url)) {
		return null;
	}
	const {protocol, origin} = new URL(url);
	return protocol === 'https:' || protocol === 'http:' ? origin : null;
}

// The page's own origin's localStorage, read in the page; none for a page not on the web, or one
// that can't be read just now, as one in the middle of going somewhere.
async function readOrigin(page: Page): Promise<StoredOrigin | null> {
	const origin = webOrigin(page.url());
	if (origin === null) {
		return null;
	}
	const items = await Result.wrapAsync(() =>
		page.evaluate(() => {
			const entries: Array<{name: string; value: string}> = [];
			for (let index = 0; index < window.localStorage.length; index++) {
				const name = window.localStorage.key(index);
				if (name !== null) {
					entries.push({name, value: window.localStorage.getItem(name) ?? ''});
				}
			}
			return entries;
		}),
	);
	return items.isOk() ? {origin, localStorage: items.value} : null;
}

// The origins read this time, each once, and those kept before that weren't read, as they were.
function mergeOrigins(read: StoredOrigin[], kept: StoredOrigin[]): StoredOrigin[] {
	const seen = new Map(read.map((origin) => [origin.origin, origin]));
	return [...seen.values(), ...kept.filter((origin) => !seen.has(origin.origin))];
}

/**
 * The snapshot of the browser's sign-ins as they are now: every cookie it has, and the
 * localStorage of each origin a page is open on, beside what `kept` had of the others.
 */
export async function takeSnapshot(context: BrowserContext, kept: Snapshot | null): Promise<Snapshot> {
	const cookies = await context.cookies();
	const read = await Promise.all(context.pages().map(readOrigin));
	return {
		cookies,
		origins: mergeOrigins(
			read.flatMap((origin) => (origin === null ? [] : [origin])),
			kept?.origins ?? [],
		),
	};
}

/**
 * Puts a snapshot into the browser: its cookies, and each origin's localStorage, set from a page on
 * the origin that loads nothing of the site's, as Playwright's own restore does, and closed after.
 */
export async function restoreSnapshot(context: BrowserContext, snapshot: Snapshot): Promise<void> {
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

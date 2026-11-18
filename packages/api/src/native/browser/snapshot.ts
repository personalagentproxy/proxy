import type {BrowserContext} from 'playwright-core';
import type {Result} from 'ts-results-es';
import {z} from 'zod';

import type {ApiError} from '@proxy/utils';

import {encryptSecret} from '../../utils/secret-crypto';
import {readStoredJson} from '../../utils/stored-json';

/**
 * What is kept of a website's sign-in: the browser's cookies, httpOnly ones included, and each
 * origin's localStorage, as Playwright's storage state has them. It is a website connection's
 * credential, encrypted, read from a browser when the person is done signing in and restored into
 * each new browser for the site. IndexedDB and sessionStorage are not kept.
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
});

const snapshotSchema = z.object({
	cookies: z.array(cookieSchema),
	origins: z.array(z.object({origin: z.string(), localStorage: z.array(z.object({name: z.string(), value: z.string()}))})),
});

export type Snapshot = z.infer<typeof snapshotSchema>;

// What a page restoring localStorage is answered with, for every request: the origin's own page
// is never loaded, so none of its scripts run, and nothing is asked of the site.
const BLANK_PAGE = {status: 200, contentType: 'text/html', body: '<!doctype html><title></title>'};

/** The snapshot of the browser's sign-ins as they are now. */
export async function takeSnapshot(context: BrowserContext): Promise<Snapshot> {
	const {cookies, origins} = await context.storageState();
	return {cookies, origins};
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

import {chromium, type Browser, type BrowserContext} from 'playwright-core';
import {Err, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

/**
 * Driving a browser over the Chrome DevTools Protocol, with Playwright: each use connects to the
 * browser at its CDP address, does its work in the browser's one context, and in the browser itself
 * for what is its own, as its tabs (targets.ts), and disconnects, which leaves the browser running
 * as it was, its tabs and what was typed in them included. Nothing is held between requests, since
 * either of the api's instances may serve the next one, and several may drive one browser at once,
 * each in its own tabs.
 */

// How long connecting may take before the browser counts as out of reach.
const CONNECT_MS = 15_000;

const UNREACHABLE = 'The browser could not be reached. Try again in a moment.';

/**
 * What `use` answered in the browser at `cdpUrl`; a browser that can't be reached, or fails on the
 * way, is out of reach.
 */
export async function inBrowser<T>(cdpUrl: string, use: (context: BrowserContext, browser: Browser) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	const connected = await Result.wrapAsync(() => chromium.connectOverCDP(cdpUrl, {timeout: CONNECT_MS}));
	if (connected.isErr()) {
		return Err(ApiErr.providerUnreachable(connected.error, UNREACHABLE));
	}
	const browser = connected.value;
	const context = browser.contexts()[0];
	const used = context === undefined ? Err(new Error('The browser has no context')) : await Result.wrapAsync(() => use(context, browser));
	// Over CDP, closing only disconnects: the browser keeps running.
	await Result.wrapAsync(() => browser.close());
	if (used.isErr()) {
		return Err(ApiErr.providerUnreachable(used.error, UNREACHABLE));
	}
	return used.value;
}

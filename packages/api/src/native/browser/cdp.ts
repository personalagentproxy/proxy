import {chromium, type BrowserContext} from 'playwright-core';
import {Err, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

/**
 * Driving a browser over the Chrome DevTools Protocol, with Playwright: each use connects to the
 * browser at its CDP address, does its work in the browser's one context and disconnects, which
 * leaves the browser running as it was, its pages and what was typed in them included. Nothing is
 * held between requests, since either of the api's instances may serve the next one.
 */

// How long connecting may take before the browser counts as out of reach.
const CONNECT_MS = 15_000;

const UNREACHABLE = 'The browser could not be reached. Try again in a moment.';

/** What `use` came to in the browser at `cdpUrl`; a browser that can't be reached, or fails on the way, is out of reach. */
export async function withBrowserContext<T>(cdpUrl: string, use: (context: BrowserContext) => Promise<T>): Promise<Result<T, ApiError>> {
	const connected = await Result.wrapAsync(() => chromium.connectOverCDP(cdpUrl, {timeout: CONNECT_MS}));
	if (connected.isErr()) {
		return Err(ApiErr.providerUnreachable(connected.error, UNREACHABLE));
	}
	const browser = connected.value;
	const context = browser.contexts()[0];
	const used = context === undefined ? Err(new Error('The browser has no context')) : await Result.wrapAsync(() => use(context));
	// Over CDP, closing only disconnects: the browser keeps running.
	await Result.wrapAsync(() => browser.close());
	return used.mapErr((cause) => ApiErr.providerUnreachable(cause, UNREACHABLE));
}

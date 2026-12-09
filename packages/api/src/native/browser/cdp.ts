import {setTimeout as sleep} from 'node:timers/promises';

import {chromium, type Browser, type BrowserContext} from 'playwright-core';
import {Err, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

/**
 * Driving a browser over the Chrome DevTools Protocol, with Playwright: each use connects, works in
 * the browser's one context, and disconnects, leaving the browser and its tabs running as they were.
 * Nothing is held between requests, since either of the api's instances may serve the next one.
 */

export const UNREACHABLE = 'The browser could not be reached. Try again in a moment.';

export function unreachable(cause: unknown): ApiError {
	return ApiErr.providerUnreachable(cause, UNREACHABLE);
}

/**
 * What `work` came to, or a failure once `ms` passed without it ending, as a step a page never
 * answers, so a change holding a profile's lease ends in time. A connection closed on a failure
 * ends any step of it still waiting.
 */
export function bounded<T>(work: Promise<T>, ms = 10_000): Promise<T> {
	const late = sleep(ms, undefined, {ref: false}).then((): never => {
		throw new Error(`No answer within ${ms / 1000} s`);
	});
	return Promise.race([work, late]);
}

/** A connection to the browser at `cdpUrl`, given up on after 15 seconds. */
export function connect(cdpUrl: string): Promise<Result<Browser, Error>> {
	return Result.wrapAsync<Browser, Error>(() => chromium.connectOverCDP(cdpUrl, {timeout: 15_000}));
}

/** What `use` answered in the browser at `cdpUrl`; a browser that can't be reached, or fails on the way, is out of reach. */
export async function inBrowser<T>(cdpUrl: string, use: (context: BrowserContext, browser: Browser) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	const connected = await connect(cdpUrl);
	if (connected.isErr()) {
		return Err(unreachable(connected.error));
	}
	const browser = connected.value;
	const context = browser.contexts()[0];
	const used = context === undefined ? Err(new Error('The browser has no context')) : await Result.wrapAsync(() => use(context, browser));
	// Over CDP, closing only disconnects: the browser keeps running.
	await Result.wrapAsync(() => bounded(browser.close()));
	return used.isErr() ? Err(unreachable(used.error)) : used.value;
}

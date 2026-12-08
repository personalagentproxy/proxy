import type {BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import {BROWSER_PAGE_CHARACTERS, isOnSite} from '@proxy/integrations';

import {cutIntoParts, describePage, outlineLines} from './outline';

/**
 * A website's page as an agent's tools see it, in a browser reached anew on each call: "the page"
 * is the browser's last one, since sites open new tabs. Going somewhere waits for the document,
 * then a moment for the network to go quiet; reading it is its accessibility tree as an outline
 * (outline.ts). The site is where the browser starts, not where it has to stay: an agent opens any
 * web page, over https or http. Acting on the page is act.ts's.
 */

// How long going somewhere may take before it is given up, and how long after the document a
// page is given to finish what it loads, which many never quite do.
export const NAVIGATION_MS = 30_000;
export const SETTLE_MS = 3_000;

// Says it has a scheme: `https:`, `mailto:` or any other.
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// Whether `url` is a web page's address, over https or http.
function isWebPage(url: string): boolean {
	return URL.canParse(url) && ['https:', 'http:'].includes(new URL(url).protocol);
}

function notWebPageError(asked: string): ApiError {
	return ApiErr.validationError(`${asked} is not the address of a web page: give one over https or http, or a path of the page the browser is at.`);
}

// An address asked for as a whole one: with its scheme, or the site's host and a path without it
// (`www.shop.com/orders`); null for a path.
function wholeAddress(site: string, asked: string): string | null {
	if (SCHEME.test(asked) || asked.startsWith('//')) {
		return asked;
	}
	const whole = `https://${asked}`;
	if (/^[/.?#]/.test(asked) || !URL.canParse(whole) || !isOnSite(site, new URL(whole).hostname)) {
		return null;
	}
	return whole;
}

/**
 * The address an agent asked for: none is the site's start page; a whole address is taken as it
 * is, where it is a web page's; anything else is a path, gone on from the page the browser is at,
 * where that is a web page, from the site's start page where it isn't.
 */
export function addressOf(site: string, asked: string | undefined, current: string | null): Result<string, ApiError> {
	const start = `https://${site}/`;
	const trimmed = asked?.trim() ?? '';
	if (trimmed === '') {
		return Ok(start);
	}
	const whole = wholeAddress(site, trimmed);
	const base = whole === null && current !== null && isWebPage(current) ? current : start;
	if (!URL.canParse(whole ?? trimmed, base)) {
		return Err(notWebPageError(trimmed));
	}
	const address = new URL(whole ?? trimmed, base);
	if (!isWebPage(address.href)) {
		return Err(notWebPageError(trimmed));
	}
	return Ok(address.href);
}

/** The page an agent's tools work on: the browser's last, as a tab a link opened. */
export async function currentPage(context: BrowserContext): Promise<Page> {
	return context.pages().at(-1) ?? (await context.newPage());
}

// Why going to `address` failed, in words an agent can act on.
function navigationError(address: string, cause: Error): ApiError {
	if (cause.name === 'TimeoutError') {
		return ApiErr.providerUnreachable(cause, `${address} took longer than ${NAVIGATION_MS / 1000} seconds to open, so it was given up. The site may be slow just now: try again, or another page.`);
	}
	// Playwright's first line says what happened (net::ERR_NAME_NOT_RESOLVED); the rest is its log.
	const said = (cause.message.split('\n')[0] ?? '').replace(/^page\.goto:\s*/, '');
	return ApiErr.providerUnreachable(cause, `${address} could not be opened: ${said}`);
}

/** Takes the browser's page to the address asked for (`addressOf`), waiting for it to load. */
export async function goTo(context: BrowserContext, site: string, asked: string | undefined): Promise<Result<void, ApiError>> {
	const page = await currentPage(context);
	const address = addressOf(site, asked, page.url());
	if (address.isErr()) {
		return address;
	}
	const went = await Result.wrapAsync(() => page.goto(address.value, {waitUntil: 'domcontentloaded', timeout: NAVIGATION_MS}));
	if (went.isErr()) {
		return Err(navigationError(address.value, went.error instanceof Error ? went.error : new Error(String(went.error))));
	}
	// Quiet or not, the page is read once the moment is up.
	await Result.wrapAsync(() => page.waitForLoadState('networkidle', {timeout: SETTLE_MS}));
	return Ok(undefined);
}

/** The browser's page as an agent reads it: its title and address, and the part asked for of its outline, from 1. */
export async function readPage(context: BrowserContext, part: number): Promise<Result<string, ApiError>> {
	const page = await currentPage(context);
	// A page in the middle of loading is read once it has its document, or as it is after a moment.
	await Result.wrapAsync(() => page.waitForLoadState('domcontentloaded', {timeout: SETTLE_MS}));
	// The main frame's tree alone: a frame's own document, as an embedded checkout's, isn't read.
	const cdp = await context.newCDPSession(page);
	const {nodes} = await cdp.send('Accessibility.getFullAXTree');
	await Result.wrapAsync(() => cdp.detach());
	const title = await page.title();
	const url = page.url();
	const parts = cutIntoParts(outlineLines(nodes, url), BROWSER_PAGE_CHARACTERS);
	if (part > parts.length) {
		return Err(ApiErr.validationError(`The page has ${parts.length === 1 ? 'one part' : `${parts.length} parts`}: give a part from 1 to ${parts.length}.`));
	}
	return Ok(describePage({title, url, parts, part}));
}

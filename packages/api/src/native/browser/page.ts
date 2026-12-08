import type {BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import {BROWSER_PAGE_CHARACTERS} from '@proxy/integrations';

import {cutIntoParts, describePage, outlineLines} from './outline';

/**
 * A page as an agent's tools see it, in a profile's browser reached anew on each call: "the page"
 * is the browser's last one, since sites open new tabs. Going somewhere waits for the document,
 * then a moment for the network to go quiet; reading it is its accessibility tree as an outline
 * (outline.ts). An agent opens any web page, over https or http, by its whole address or a path
 * from the page the browser is at. Acting on the page is act.ts's.
 */

// How long going somewhere may take before it is given up, and how long after the document a
// page is given to finish what it loads, which many never quite do.
export const NAVIGATION_MS = 30_000;
export const SETTLE_MS = 3_000;

// A label of a hostname: letters, digits and hyphens, neither first nor last a hyphen.
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// A top-level name: letters, or an internationalized one as the URL spells it; never digits, so
// an IP address's last number is never taken for one.
const TOP_LEVEL = /^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

// Says it is a path, of the page the browser is at, from its first character.
const PATH = /^[/.?#]/;

// The endings of files' names a web page links to, or a repository holds, beside it.
const FILE_ENDING = /\.(html?|php|aspx?|jsp|cgi|json|xml|txt|pdf|md|js|css|png|jpe?g|gif|svg|webp|ico|csv|zip|rs|py)$/i;

// One segment with a file's ending (`index.html`, `README.md`): a name a host could have, as
// readme.md is one, but from a web page more likely the file beside it.
function isFileName(asked: string): boolean {
	return !asked.includes('/') && !PATH.test(asked) && FILE_ENDING.test(asked.split(/[?#]/)[0] ?? '');
}

// Whether `url` is a web page's address, over https or http.
function isWebPage(url: string): boolean {
	return URL.canParse(url) && ['https:', 'http:'].includes(new URL(url).protocol);
}

function notWebPageError(asked: string): ApiError {
	return ApiErr.validationError(`${asked} is not the address of a web page: give one over https or http, or a path of the page the browser is at.`);
}

// A host and what follows it, written without a scheme (`amazon.com/orders`), as that page over
// https; null for anything else, as a path (`orders/2`) or an address with a sign-in in it.
function bareAddress(asked: string): string | null {
	const whole = `https://${asked}`;
	if (PATH.test(asked) || !URL.canParse(whole)) {
		return null;
	}
	const url = new URL(whole);
	const labels = url.hostname.split('.');
	const named = labels.length > 1 && TOP_LEVEL.test(labels.at(-1) ?? '') && labels.every((label) => LABEL.test(label));
	if (!named || url.username !== '' || url.password !== '') {
		return null;
	}
	return url.href;
}

/**
 * The address an agent asked for, where it is a whole one: taken as it is, where it is a web
 * page's, and one written without its scheme over https; null for a path, which goes on from a
 * page. An address of anything but a web page is refused.
 */
export function wholeAddress(asked: string): Result<string | null, ApiError> {
	const trimmed = asked.trim();
	if (trimmed === '') {
		return Err(ApiErr.validationError('Give the address of the page to open, such as https://example.org/orders.'));
	}
	if (isWebPage(trimmed)) {
		return Ok(new URL(trimmed).href);
	}
	const bare = bareAddress(trimmed);
	if (bare !== null) {
		return Ok(bare);
	}
	// With a scheme of its own, it is no path, but no web page either: `mailto:`, `file:`.
	if (URL.canParse(trimmed)) {
		return Err(notWebPageError(trimmed));
	}
	return Ok(null);
}

/**
 * The page an agent asked for: a whole address (`wholeAddress`), or a path gone on from the page
 * the browser is at, which has to be a web page for it. From a web page, a file's name alone
 * (`index.html`) is a path, though it could be a host.
 */
export function addressOf(asked: string, current: string | null): Result<string, ApiError> {
	const trimmed = asked.trim();
	const fromPage = current !== null && isWebPage(current);
	const whole = fromPage && isFileName(trimmed) ? Ok(null) : wholeAddress(trimmed);
	if (whole.isErr()) {
		return whole;
	}
	if (whole.value !== null) {
		return Ok(whole.value);
	}
	if (current === null || !fromPage) {
		return Err(ApiErr.validationError(`${trimmed} is a path, but the browser is at no web page to go on from: give a whole address, such as https://example.org/orders.`));
	}
	if (!URL.canParse(trimmed, current)) {
		return Err(notWebPageError(trimmed));
	}
	const address = new URL(trimmed, current);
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
		return ApiErr.providerUnreachable(cause, `${address} took longer than ${NAVIGATION_MS / 1000} seconds to open, so it was given up. Its site may be slow just now: try again, or another page.`);
	}
	// Playwright's first line says what happened (net::ERR_NAME_NOT_RESOLVED); the rest is its log.
	const said = (cause.message.split('\n')[0] ?? '').replace(/^page\.goto:\s*/, '');
	return ApiErr.providerUnreachable(cause, `${address} could not be opened: ${said}`);
}

/** Takes the browser's page to the address asked for (`addressOf`), waiting for it to load. */
export async function goTo(context: BrowserContext, asked: string): Promise<Result<void, ApiError>> {
	const page = await currentPage(context);
	const address = addressOf(asked, page.url());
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

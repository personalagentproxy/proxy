import type {BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import {BROWSER_PAGE_CHARACTERS, isOnSite} from '@proxy/integrations';

import {cutIntoParts, describePage, outlineLines} from './outline';

/**
 * A website's page as an agent's tools see it, in a browser reached anew on each call: "the page"
 * is the browser's last one, since sites open new tabs. Going somewhere waits for the document,
 * then a moment for the network to go quiet; reading it is its accessibility tree as an outline
 * (outline.ts). The guard is here too: an agent opens only the site's own pages, over https, its
 * subdomains included, and of a page the browser ended up at off the site, by a redirect or a
 * link's new tab, it is told only where that is. Acting on the page is act.ts's.
 */

// How long going somewhere may take before it is given up, and how long after the document a
// page is given to finish what it loads, which many never quite do.
export const NAVIGATION_MS = 30_000;
export const SETTLE_MS = 3_000;

// Says it has a scheme: `https:`, `mailto:` or any other.
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Whether `url` is a page of the site: over https, on its host or a subdomain. */
export function isSitePage(site: string, url: string): boolean {
	if (!URL.canParse(url)) {
		return false;
	}
	const {protocol, hostname} = new URL(url);
	return protocol === 'https:' && isOnSite(site, hostname);
}

function offSiteError(site: string, asked: string): ApiError {
	return ApiErr.validationError(`${asked} is not a page of ${site}: only the site’s own pages open here, over https, its subdomains included.`);
}

// An address asked for as a whole one, with its scheme or as a host and path
// (`www.shop.com/orders`, where the host is the site's); null for a path.
function wholeAddress(site: string, asked: string): string | null {
	if (SCHEME.test(asked) || asked.startsWith('//')) {
		return asked;
	}
	if (/^[/.?#]/.test(asked) || !isSitePage(site, `https://${asked}`)) {
		return null;
	}
	return `https://${asked}`;
}

/**
 * The address an agent asked for, where it is the site's: none is the site's start page; a whole
 * address has to be a page of the site; anything else is a path, gone on from `current` where the
 * browser is on the site, from the start page where it isn't.
 */
export function addressOnSite(site: string, asked: string | undefined, current: string | null): Result<string, ApiError> {
	const start = `https://${site}/`;
	const trimmed = asked?.trim() ?? '';
	if (trimmed === '') {
		return Ok(start);
	}
	const whole = wholeAddress(site, trimmed);
	const base = whole === null && current !== null && isSitePage(site, current) ? current : start;
	if (!URL.canParse(whole ?? trimmed, base)) {
		return Err(offSiteError(site, trimmed));
	}
	const address = new URL(whole ?? trimmed, base);
	if (!isSitePage(site, address.href) || address.username !== '' || address.password !== '') {
		return Err(offSiteError(site, trimmed));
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

/** Takes the browser's page to the address asked for (`addressOnSite`), waiting for it to load. */
export async function goTo(context: BrowserContext, site: string, asked: string | undefined): Promise<Result<void, ApiError>> {
	const page = await currentPage(context);
	const address = addressOnSite(site, asked, page.url());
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

/** What an agent is told of a page off the site: only where it is. */
export function offSite(site: string, url: string): string {
	return `The browser is at ${url}, which is not a page of ${site}, so nothing of it is shown. Open a page of ${site} with browser_open to go on.`;
}

/**
 * The browser's page as an agent reads it: its title and address, and the part asked for of its
 * outline, from 1; where it is off the site, only where it is.
 */
export async function readPage(context: BrowserContext, site: string, part: number): Promise<Result<string, ApiError>> {
	const page = await currentPage(context);
	// A page in the middle of loading is read once it has its document, or as it is after a moment.
	await Result.wrapAsync(() => page.waitForLoadState('domcontentloaded', {timeout: SETTLE_MS}));
	if (!isSitePage(site, page.url())) {
		return Ok(offSite(site, page.url()));
	}
	// The main frame's tree alone: a frame's own document, as an embedded checkout's, isn't read.
	const cdp = await context.newCDPSession(page);
	const {nodes} = await cdp.send('Accessibility.getFullAXTree');
	await Result.wrapAsync(() => cdp.detach());
	const title = await page.title();
	// Read again after the tree, in case the page went off the site meanwhile.
	const url = page.url();
	if (!isSitePage(site, url)) {
		return Ok(offSite(site, url));
	}
	const parts = cutIntoParts(outlineLines(nodes, url), BROWSER_PAGE_CHARACTERS);
	if (part > parts.length) {
		return Err(ApiErr.validationError(`The page has ${parts.length === 1 ? 'one part' : `${parts.length} parts`}: give a part from 1 to ${parts.length}.`));
	}
	return Ok(describePage({title, url, parts, part}));
}

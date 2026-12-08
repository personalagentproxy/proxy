import type {BrowserContext} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

import {currentPage, isSitePage, SETTLE_MS} from './page';

/**
 * A picture of the page the browser is at, as a PNG: what it shows in the browser's window, or the
 * whole of it, top to bottom. It shows no more than reading it tells (page.ts): nothing of a page
 * off the site, only where it is, and none of the frames embedded in it, as a checkout's card
 * fields or an ad, which are blacked out, since only the page's own document is read.
 */

// How long taking the picture may take, a long page's whole included, before it is given up.
const SCREENSHOT_MS = 20_000;

/** The picture, with the page's title and address; or, where the page is off the site, only where it is. */
export type Screenshot = {kind: 'taken'; png: Uint8Array<ArrayBuffer>; title: string; url: string} | {kind: 'off_site'; url: string};

/** A picture of the browser's page, its window's worth, or with `whole` all of it. */
export async function screenshotPage(context: BrowserContext, site: string, whole: boolean): Promise<Result<Screenshot, ApiError>> {
	const page = await currentPage(context);
	// A page in the middle of loading is pictured once it has its document, or as it is after a moment.
	await Result.wrapAsync(() => page.waitForLoadState('domcontentloaded', {timeout: SETTLE_MS}));
	if (!isSitePage(site, page.url())) {
		return Ok({kind: 'off_site', url: page.url()});
	}
	const taken = await Result.wrapAsync(() =>
		page.screenshot({type: 'png', fullPage: whole, animations: 'disabled', caret: 'hide', mask: [page.locator('iframe')], maskColor: '#000000', timeout: SCREENSHOT_MS}),
	);
	if (taken.isErr()) {
		return Err(ApiErr.providerUnreachable(taken.error, `The page could not be pictured in ${SCREENSHOT_MS / 1000} seconds. Try again, or without whole where it is a long page.`));
	}
	const title = await page.title();
	// Read again after the picture, in case the page went off the site meanwhile.
	const url = page.url();
	if (!isSitePage(site, url)) {
		return Ok({kind: 'off_site', url});
	}
	return Ok({kind: 'taken', png: new Uint8Array(taken.value), title, url});
}

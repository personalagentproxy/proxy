import type {Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

import {SETTLE_MS} from './page';

/**
 * A picture of the page a task's tab is at, as a PNG: what it shows in the browser's window, or the
 * whole of it, top to bottom. It shows no more than reading it tells (page.ts): none of the frames
 * embedded in it, as a checkout's card fields or an ad, which are blacked out, since only the
 * page's own document is read.
 */

// How long taking the picture may take, a long page's whole included, before it is given up.
const SCREENSHOT_MS = 20_000;

/** The picture, with the page's title and address. */
export type Screenshot = {png: Uint8Array<ArrayBuffer>; title: string; url: string};

/** A picture of the tab's page, its window's worth, or with `whole` all of it. */
export async function screenshotPage(page: Page, whole: boolean): Promise<Result<Screenshot, ApiError>> {
	// A page in the middle of loading is pictured once it has its document, or as it is after a moment.
	await Result.wrapAsync(() => page.waitForLoadState('domcontentloaded', {timeout: SETTLE_MS}));
	const taken = await Result.wrapAsync(() =>
		page.screenshot({type: 'png', fullPage: whole, animations: 'disabled', caret: 'hide', mask: [page.locator('iframe')], maskColor: '#000000', timeout: SCREENSHOT_MS}),
	);
	if (taken.isErr()) {
		return Err(ApiErr.providerUnreachable(taken.error, `The page could not be pictured in ${SCREENSHOT_MS / 1000} seconds. Try again, or without whole where it is a long page.`));
	}
	return Ok({png: new Uint8Array(taken.value), title: await page.title(), url: page.url()});
}

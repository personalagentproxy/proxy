import type {BrowserContext, Page} from 'playwright-core';
import {Err, Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';

import {bounded, unreachable} from './cdp';

/**
 * A browser's tabs, over the Chrome DevTools Protocol: each a target, by an id the browser gives it,
 * the same on every connection, which is how a browser's row names the tab it browses in
 * (schema.prisma BrowserSession), since Playwright's pages last only as long as a connection.
 */

/** The id the browser gives the page's tab. */
export async function targetIdOf(context: BrowserContext, page: Page): Promise<Result<string, ApiError>> {
	const read = await Result.wrapAsync(async () => {
		const cdp = await bounded(context.newCDPSession(page));
		const {targetInfo} = await bounded(cdp.send('Target.getTargetInfo'));
		await Result.wrapAsync(() => bounded(cdp.detach()));
		return targetInfo.targetId;
	});
	return read.mapErr(unreachable);
}

/** A tab of the browser: its page, as Playwright drives it, and the id the browser gives it. */
export type Tab = {page: Page; targetId: string};

/**
 * The tab `targetId`; where the browser has no such tab any more, as a sign-in's popup that closed
 * itself, the last of the others; null where it has none.
 */
export async function currentTab(context: BrowserContext, targetId: string): Promise<Tab | null> {
	const read = await Promise.all(context.pages().map(async (page) => ({page, id: await targetIdOf(context, page)})));
	const tabs = read.flatMap(({page, id}) => (id.isOk() ? [{page, targetId: id.value}] : []));
	return tabs.find((tab) => tab.targetId === targetId) ?? tabs.at(-1) ?? null;
}

/** A new tab, on a blank page. */
export async function openTab(context: BrowserContext): Promise<Result<Tab, ApiError>> {
	const opened = await Result.wrapAsync(() => bounded(context.newPage()));
	if (opened.isErr()) {
		return Err(unreachable(opened.error));
	}
	const page = opened.value;
	return (await targetIdOf(context, page)).map((targetId) => ({page, targetId}));
}

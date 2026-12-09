import type {Browser, BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';

import {bounded, unreachable} from './cdp';

/**
 * A browser's tabs, over the Chrome DevTools Protocol: each a target, by an id the browser gives it,
 * the same on every connection (schema.prisma BrowserTab), with the tab that opened it, read from
 * the browser, since Playwright knows that only of tabs opened while it was connected.
 */

/** A tab of the browser: its id, where it is, and the tab that opened it, where one did and is still open. */
export type Target = {targetId: string; url: string; title: string; openerId: string | null};

/** The browser's tabs, as it has them now. */
export async function listTargets(browser: Browser): Promise<Result<Target[], ApiError>> {
	const listed = await Result.wrapAsync(async () => {
		const cdp = await bounded(browser.newBrowserCDPSession());
		const {targetInfos} = await bounded(cdp.send('Target.getTargets'));
		await Result.wrapAsync(() => bounded(cdp.detach()));
		return targetInfos;
	});
	const pages = listed.map((targets) => targets.filter((target) => target.type === 'page'));
	return pages.map((targets) => targets.map(({targetId, url, title, openerId}) => ({targetId, url, title, openerId: openerId ?? null}))).mapErr(unreachable);
}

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

/** The page of the tab `targetId`, as Playwright drives it; null where the browser has no such tab any more. */
export async function pageOf(context: BrowserContext, targetId: string): Promise<Page | null> {
	const ids = await Promise.all(context.pages().map(async (page) => ({page, id: await targetIdOf(context, page)})));
	return ids.find(({id}) => id.isOk() && id.value === targetId)?.page ?? null;
}

/** The id of a new tab, on a blank page. */
export async function openPage(context: BrowserContext): Promise<Result<string, ApiError>> {
	const opened = await Result.wrapAsync(() => bounded(context.newPage()));
	return opened.isErr() ? Err(unreachable(opened.error)) : targetIdOf(context, opened.value);
}

/** Closes the tabs; one gone already is closed. */
export async function closeTargets(browser: Browser, targetIds: string[]): Promise<Result<void, ApiError>> {
	if (targetIds.length === 0) {
		return Ok(undefined);
	}
	const session = await Result.wrapAsync(() => bounded(browser.newBrowserCDPSession()));
	if (session.isErr()) {
		return Err(unreachable(session.error));
	}
	const cdp = session.value;
	// A tab closed meanwhile answers that there is no such target, which is what was asked.
	await Promise.all(targetIds.map((targetId) => Result.wrapAsync(() => bounded(cdp.send('Target.closeTarget', {targetId})))));
	await Result.wrapAsync(() => bounded(cdp.detach()));
	return Ok(undefined);
}

/** The tabs opened by those of `openers`, at any depth, as a sign-in's popup opens another, which aren't among `known`. */
export function openedBy(targets: Target[], openers: Iterable<string>, known: Iterable<string>): Target[] {
	const from = new Set(openers);
	const seen = new Set(known);
	const found: Target[] = [];
	for (let more = true; more;) {
		more = false;
		for (const target of targets) {
			if (target.openerId === null || !from.has(target.openerId) || seen.has(target.targetId)) {
				continue;
			}
			found.push(target);
			from.add(target.targetId);
			seen.add(target.targetId);
			more = true;
		}
	}
	return found;
}

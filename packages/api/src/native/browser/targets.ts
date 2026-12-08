import type {Browser, BrowserContext, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

/**
 * A browser's tabs as the browser itself has them, over the Chrome DevTools Protocol: each a
 * target, by an id the browser gives it, the same on every connection to the browser, which is
 * how a tab is told apart from one connection to the next (schema.prisma BrowserTab), and which
 * tab opened it, as a link to another tab or a sign-in's popup does, read from the browser rather
 * than from Playwright, which knows it only of tabs opened while it was connected. Every tab is
 * shown and driven where it is, none needing to be in front: the browsers the backend runs paint
 * each of them, so several are watched and driven at once.
 */

/** A tab of the browser: its id, where it is, and the tab that opened it, where one did and is still open. */
export type Target = {targetId: string; url: string; title: string; openerId: string | null};

const UNREACHABLE = 'The browser could not be reached. Try again in a moment.';

function unreachable(cause: unknown): ApiError {
	return ApiErr.providerUnreachable(cause, UNREACHABLE);
}

/** The browser's tabs, as it has them now. */
export async function listTargets(browser: Browser): Promise<Result<Target[], ApiError>> {
	const listed = await Result.wrapAsync(async () => {
		const cdp = await browser.newBrowserCDPSession();
		const {targetInfos} = await cdp.send('Target.getTargets');
		await Result.wrapAsync(() => cdp.detach());
		return targetInfos;
	});
	if (listed.isErr()) {
		return Err(unreachable(listed.error));
	}
	const pages = listed.value.filter((target) => target.type === 'page');
	return Ok(pages.map(({targetId, url, title, openerId}) => ({targetId, url, title, openerId: openerId ?? null})));
}

/** The id the browser gives the page's tab. */
export async function targetIdOf(context: BrowserContext, page: Page): Promise<Result<string, ApiError>> {
	const read = await Result.wrapAsync(async () => {
		const cdp = await context.newCDPSession(page);
		const {targetInfo} = await cdp.send('Target.getTargetInfo');
		await Result.wrapAsync(() => cdp.detach());
		return targetInfo.targetId;
	});
	return read.mapErr(unreachable);
}

/** The page of the tab `targetId`, as Playwright drives it; null where the browser has no such tab any more. */
export async function pageOf(context: BrowserContext, targetId: string): Promise<Page | null> {
	const ids = await Promise.all(context.pages().map(async (page) => ({page, id: await targetIdOf(context, page)})));
	return ids.find(({id}) => id.isOk() && id.value === targetId)?.page ?? null;
}

/** A new tab, on a blank page, and its id. */
export async function openPage(context: BrowserContext): Promise<Result<{page: Page; targetId: string}, ApiError>> {
	const opened = await Result.wrapAsync(() => context.newPage());
	if (opened.isErr()) {
		return Err(unreachable(opened.error));
	}
	const page = opened.value;
	return (await targetIdOf(context, page)).map((targetId) => ({page, targetId}));
}

/** Closes the tabs; one gone already is closed. */
export async function closeTargets(browser: Browser, targetIds: string[]): Promise<Result<void, ApiError>> {
	if (targetIds.length === 0) {
		return Ok(undefined);
	}
	const session = await Result.wrapAsync(() => browser.newBrowserCDPSession());
	if (session.isErr()) {
		return Err(unreachable(session.error));
	}
	const cdp = session.value;
	// A tab closed meanwhile answers that there is no such target, which is what was asked.
	await Promise.all(targetIds.map((targetId) => Result.wrapAsync(() => cdp.send('Target.closeTarget', {targetId}))));
	await Result.wrapAsync(() => cdp.detach());
	return Ok(undefined);
}

/**
 * The tabs opened by those of `openers`, at any depth, as a sign-in's popup opens another, which
 * aren't among `known`.
 */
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

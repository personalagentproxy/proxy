import {Err, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';

import type {NativeToolRunner} from '../tool';
import {withBrowserContext} from './cdp';
import {addressOnSite, goTo, readPage} from './page';
import {closeForTask, openedForTask, openForTask} from './sessions';

/**
 * A website's tools, each run for the caller's task on the connection's browser, which the task
 * holds while it uses it (sessions.ts): `browser_open` starts it, with the sign-in restored, or goes
 * on in it, to a page of the site; `browser_read` reads the page it is at again, or the next part
 * of a long one; `browser_close` saves the sign-in and closes it. Each answers with text, the page
 * as an outline (page.ts), and reaches the browser anew, so either api instance serves it.
 */

const openSchema = z.object({url: z.string().optional()});
const readSchema = z.object({part: z.number().int().positive().optional()});

// The params as the tool's schema has them, or what is wrong with them.
function readParams<T>(tool: string, takes: string, schema: z.ZodType<T>, params: Record<string, unknown>): Result<T, ApiError> {
	return parseSchema(schema, params).mapErr((error) => ApiErr.validationError(`${tool} takes ${takes}: ${error.kind === 'parse_error' ? error.message : ''}`));
}

/** `browser_open {url?}`: the browser, started or gone on in, at the page asked for, and the page. */
export const runBrowserOpen: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {url} = $(readParams('browser_open', 'url, where wanted', openSchema, params));
		const site = connection.account;
		// An address off the site is refused before a browser is started for it.
		$(addressOnSite(site, url, null));
		const {cdpUrl} = $(await openForTask(connection, caller.taskId));
		// What the page came to, read in the browser: the page, or why it couldn't be opened.
		const page = $(
			await withBrowserContext(cdpUrl, async (context) => {
				const went = await goTo(context, site, url);
				return went.isErr() ? went : await readPage(context, site, 1);
			}),
		);
		return $(page);
	});

/** `browser_read {part?}`: the page the browser is at, the part asked for. */
export const runBrowserRead: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {part = 1} = $(readParams('browser_read', 'part, where wanted', readSchema, params));
		const opened = $(await openedForTask(connection, caller.taskId));
		if (opened === null) {
			return $(Err(ApiErr.conflict(`No browser is open on ${connection.account}: open a page with browser_open first.`)));
		}
		const page = $(await withBrowserContext(opened.cdpUrl, (context) => readPage(context, connection.account, part)));
		return $(page);
	});

/** `browser_close {}`: the browser closed, its sign-in saved. */
export const runBrowserClose: NativeToolRunner = ({caller, connection}) =>
	Do(async ($) => {
		const closed = $(await closeForTask(connection, caller.taskId));
		return closed ? `Closed the browser on ${connection.account}, keeping its sign-in.` : `No browser was open on ${connection.account}.`;
	});

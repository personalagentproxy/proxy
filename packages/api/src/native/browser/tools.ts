import {Err, Ok, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';

import {connectionPage} from '../../connections/connection-page';
import type {StoredConnectionRow} from '../../connections/managed';
import {blobLines, ownerOf, storeBlob} from '../../blobs/blobs';
import type {NativeToolRunner} from '../tool';
import {act, type Step} from './act';
import {withBrowserContext} from './cdp';
import {goTo, readPage, wholeAddress} from './page';
import {profileTitle} from './profiles';
import {screenshotPage} from './screenshot';
import {closeForTask, handOver, openedForTask, openForTask, type AgentBrowser} from './sessions';

/**
 * A browser profile's tools, each run for the caller's task on the profile's browser, which the
 * task holds while it uses it (sessions.ts): `browser_open` starts it, with the sign-ins restored,
 * or goes on in it, to any page; `browser_read` reads the page it is at again, or the next part of
 * a long one; `browser_screenshot` makes a picture of it a blob (blobs/blobs.ts), for a drive or an
 * email; `browser_close` saves what it holds and closes it. `browser_click`,
 * `browser_type` and `browser_select` act on the page it is at, by an element's ref (act.ts);
 * `browser_hand_over` gives it to the person for a step of theirs, until they give it back.
 * Each answers with text, the page as an outline (page.ts), and reaches the browser anew, so either
 * api instance serves it.
 */

const openSchema = z.object({url: z.string().optional()});
const readSchema = z.object({part: z.number().int().positive().optional()});
const screenshotSchema = z.object({whole: z.boolean().optional()});
// A ref as the outline prints it, a number, or the same written as text.
const refSchema = z.coerce.number().int().positive();
const clickSchema = z.object({ref: refSchema});
const typeSchema = z.object({ref: refSchema, text: z.string(), submit: z.boolean().optional()});
const selectSchema = z.object({ref: refSchema, option: z.string()});
const handOverSchema = z.object({reason: z.string().trim().min(1, 'say what is ready and what the person is asked to do').max(1000)});

// The params as the tool's schema has them, or what is wrong with them.
function readParams<T>(tool: string, takes: string, schema: z.ZodType<T>, params: Record<string, unknown>): Result<T, ApiError> {
	return parseSchema(schema, params).mapErr((error) => ApiErr.validationError(`${tool} takes ${takes}: ${error.kind === 'parse_error' ? error.message : ''}`));
}

// The browser open for the task, which reading and acting need; conflict where none is.
function requireOpened(connection: StoredConnectionRow, taskId: string): Promise<Result<AgentBrowser, ApiError>> {
	return Do(async ($) => {
		const opened = $(await openedForTask(connection, taskId));
		if (opened === null) {
			return $(
				Err(
					ApiErr.conflict(
						'No browser is open in this profile: open a page with browser_open first. A browser left unused for 5 minutes is closed, and one handed to the person may have been closed by them; its sign-ins are kept either way.',
					),
				),
			);
		}
		return opened;
	});
}

/**
 * `browser_open {url?}`: the browser, started or gone on in, at the page asked for, and the page;
 * without `url`, the page the open browser is at again.
 */
export const runBrowserOpen: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {url} = $(readParams('browser_open', 'url, where wanted', openSchema, params));
		// An address that is no web page's is refused before a browser is started for it. Only a
		// whole one starts one: a new browser is at no page, for a path to go on from.
		const whole = url === undefined ? null : $(wholeAddress(url));
		const opened = whole === null ? $(await openedForTask(connection, caller.taskId)) : $(await openForTask(connection, caller.taskId));
		if (opened === null) {
			return $(
				Err(ApiErr.validationError('No browser is open in this profile, and a new one starts on no page: give url, the whole address of the page to open, such as https://example.org/orders.')),
			);
		}
		// What the page came to, read in the browser: the page, or why it couldn't be opened.
		const page = $(
			await withBrowserContext(opened.cdpUrl, async (context) => {
				const went = url === undefined ? Ok(undefined) : await goTo(context, url);
				return went.isErr() ? went : await readPage(context, 1);
			}),
		);
		return $(page);
	});

/** `browser_read {part?}`: the page the browser is at, the part asked for. */
export const runBrowserRead: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {part = 1} = $(readParams('browser_read', 'part, where wanted', readSchema, params));
		const opened = $(await requireOpened(connection, caller.taskId));
		const page = $(await withBrowserContext(opened.cdpUrl, (context) => readPage(context, part)));
		return $(page);
	});

// A screenshot's name: the host of its page, Screenshot for a page with none, and when it was
// taken, to the second, in UTC.
function screenshotName(url: string, at: Date): string {
	const host = URL.canParse(url) ? new URL(url).hostname : '';
	const stamp = at.toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '.');
	return `${host || 'Screenshot'} ${stamp}.png`;
}

/** `browser_screenshot {whole?}`: a picture of the page the browser is at, as a blob. */
export const runBrowserScreenshot: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {whole = false} = $(readParams('browser_screenshot', 'whole, where wanted', screenshotSchema, params));
		const opened = $(await requireOpened(connection, caller.taskId));
		const shot = $($(await withBrowserContext(opened.cdpUrl, (context) => screenshotPage(context, whole))));
		const blob = $(await storeBlob(ownerOf(caller.agent), {name: screenshotName(shot.url, new Date()), type: 'image/png'}, new Blob([shot.png]).stream()));
		const what = whole ? 'the whole page' : 'the page as the browser’s window shows it';
		return [`Took a screenshot of ${what}: “${shot.title}”, ${shot.url}.`, ...blobLines(blob)].join('\n');
	});

// The step done on the page the task's browser is at, and the page after.
function actOnPage(connection: StoredConnectionRow, taskId: string, step: Step): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const opened = $(await requireOpened(connection, taskId));
		const page = $(await withBrowserContext(opened.cdpUrl, (context) => act(context, step)));
		return $(page);
	});
}

/** `browser_click {ref}`: the element clicked, and the page after. */
export const runBrowserClick: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {ref} = $(readParams('browser_click', 'ref', clickSchema, params));
		return $(await actOnPage(connection, caller.taskId, {kind: 'click', ref}));
	});

/** `browser_type {ref, text, submit?}`: the field holding `text`, Enter pressed after with `submit`, and the page after. */
export const runBrowserType: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {ref, text, submit = false} = $(readParams('browser_type', 'ref and text, and submit where wanted', typeSchema, params));
		return $(await actOnPage(connection, caller.taskId, {kind: 'type', ref, text, submit}));
	});

/** `browser_select {ref, option}`: the option chosen in the list, and the page after. */
export const runBrowserSelect: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {ref, option} = $(readParams('browser_select', 'ref and option', selectSchema, params));
		return $(await actOnPage(connection, caller.taskId, {kind: 'select', ref, option}));
	});

/** `browser_hand_over {reason}`: the task's browser the person's, for a step of theirs, and the address of the page they take it on. */
export const runBrowserHandOver: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {reason} = $(readParams('browser_hand_over', 'reason', handOverSchema, params));
		const opened = $(await requireOpened(connection, caller.taskId));
		$(await handOver(connection, opened, reason));
		const page = connectionPage(caller.agent.orgSlug, connection.id);
		const where = page === null ? `Tell them to open “${profileTitle(connection)}” among their connections in Personal Agent Proxy` : `Send them this link: ${page}`;
		return `The browser is the person’s now, open on the page it was at. ${where}, where they see what you asked and do it in the browser. Nothing can be done in it until they give it back, and one not given back in 30 minutes is closed, its sign-ins kept. Once they say they are done, read the page with browser_read and go on from it as they left it.`;
	});

/** `browser_close {}`: the browser closed, what it holds saved. */
export const runBrowserClose: NativeToolRunner = ({caller, connection}) =>
	Do(async ($) => {
		const closed = $(await closeForTask(connection, caller.taskId));
		return closed ? 'Closed the browser, keeping its sign-ins in the profile.' : 'No browser was open in this profile.';
	});

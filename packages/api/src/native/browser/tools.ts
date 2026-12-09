import {Err, Ok, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';

import {connectionPage} from '../../connections/connection-page';
import type {StoredConnectionRow} from '../../connections/managed';
import {blobLines, ownerOf, storeBlob} from '../../blobs/blobs';
import type {NativeToolRunner} from '../tool';
import {act, type Step} from './act';
import {goTo, readPage, wholeAddress} from './page';
import {profileTitle} from './profiles';
import {screenshotPage} from './screenshot';
import {closeForTask, handOverTab, inTasksTab, isShared, keepOpened, type TaskTab} from './sessions';

/**
 * A browser profile's tools, each run for the caller's task in its own tab of the profile's
 * browser, its newest (sessions.ts), beside other tasks' tabs, which share its sign-ins:
 * `browser_open` opens the tab, starting the browser where none runs, with the sign-ins restored,
 * or goes on in it, to any page; `browser_read` reads the page it is at again, or the next part of
 * a long one; `browser_screenshot` makes a picture of it a blob (blobs/blobs.ts), for a drive or an
 * email; `browser_close` saves what the browser holds and closes the tabs the task holds, a sub-task
 * leaving the tab of the task above it to that task. `browser_click`,
 * `browser_type` and `browser_select` act on the page it is at, by an element's ref (act.ts);
 * `browser_hand_over` gives the tab to the person, and anyone else the profile is shared with, for a
 * step only a person can do, until one of them gives it back.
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

const NO_TAB =
	'This task has no tab open in this profile’s browser: open a page with browser_open first. A task’s tab left unused for 5 minutes is closed, and so are a finished task’s, and one handed over may have been closed by whoever took it; the profile’s sign-ins are kept either way.';

// What `use` came to in the task's tab, which reading and acting need; conflict where it has none.
function inOpenTab<T>(connection: StoredConnectionRow, taskId: string, use: (tab: TaskTab) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const used = $(await inTasksTab(connection, taskId, false, use));
		if (used === null) {
			return $(Err(ApiErr.conflict(NO_TAB)));
		}
		return used;
	});
}

/**
 * `browser_open {url?}`: the task's tab, opened or gone on in, at the page asked for, and the page;
 * without `url`, the page the tab is at again.
 */
export const runBrowserOpen: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {url} = $(readParams('browser_open', 'url, where wanted', openSchema, params));
		// An address that is no web page's is refused before a tab is opened for it. Only a whole one
		// opens one: a new tab is at no page, for a path to go on from.
		const whole = url === undefined ? null : $(wholeAddress(url));
		// What the page came to: the page, or why it couldn't be opened.
		const page = $(
			await inTasksTab(connection, caller.taskId, whole !== null, async ({page: tab}) => {
				const went = url === undefined ? Ok(undefined) : await goTo(tab, url);
				return went.isErr() ? went : await readPage(tab, 1);
			}),
		);
		if (page === null) {
			return $(
				Err(
					ApiErr.validationError(
						'This task has no tab open in this profile’s browser, and a new one opens on no page: give url, the whole address of the page to open, such as https://example.org/orders.',
					),
				),
			);
		}
		return page;
	});

/** `browser_read {part?}`: the page the task's tab is at, the part asked for. */
export const runBrowserRead: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {part = 1} = $(readParams('browser_read', 'part, where wanted', readSchema, params));
		return $(await inOpenTab(connection, caller.taskId, ({page}) => readPage(page, part)));
	});

// A screenshot's name: the host of its page, Screenshot for a page with none, and when it was
// taken, to the second, in UTC.
function screenshotName(url: string, at: Date): string {
	const host = URL.canParse(url) ? new URL(url).hostname : '';
	const stamp = at.toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '.');
	return `${host || 'Screenshot'} ${stamp}.png`;
}

/** `browser_screenshot {whole?}`: a picture of the page the task's tab is at, as a blob. */
export const runBrowserScreenshot: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {whole = false} = $(readParams('browser_screenshot', 'whole, where wanted', screenshotSchema, params));
		const shot = $(await inOpenTab(connection, caller.taskId, ({page}) => screenshotPage(page, whole)));
		const blob = $(await storeBlob(ownerOf(caller.agent), {name: screenshotName(shot.url, new Date()), type: 'image/png'}, new Blob([shot.png]).stream()));
		const what = whole ? 'the whole page' : 'the page as the tab’s window shows it';
		return [`Took a screenshot of ${what}: “${shot.title}”, ${shot.url}.`, ...blobLines(blob)].join('\n');
	});

// The step done on the page the task's tab is at, and the page after.
function actOnPage(connection: StoredConnectionRow, taskId: string, step: Step): Promise<Result<string, ApiError>> {
	return inOpenTab(connection, taskId, ({tab, page}) => act(page, step, (opened) => keepOpened(tab, opened)));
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

// Whom a tab handed over is handed to: the person, or, for a profile shared, everyone it is shared
// with, any of whom takes it; a built-in profile is never shared.
function handedTo(connection: StoredConnectionRow): string {
	if (!isShared(connection)) {
		return 'The tab is the person’s now, open on the page it was at.';
	}
	return 'The tab is handed over, open on the page it was at, to the people this profile is shared with, the person among them: any of them can take it and give it back.';
}

/**
 * `browser_hand_over {reason}`: the task's tab handed to the person, and anyone else the profile is
 * shared with, for a step only a person can do, and the address of the profile's page, where they
 * take it.
 */
export const runBrowserHandOver: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {reason} = $(readParams('browser_hand_over', 'reason', handOverSchema, params));
		$(await inOpenTab(connection, caller.taskId, ({tab}) => handOverTab(tab, reason)));
		const page = connectionPage(caller.agent.orgSlug, connection.id);
		const where = page === null ? `Tell them to open “${profileTitle(connection)}” among their connections in Personal Agent Proxy` : `Send them this link, the profile’s page: ${page}`;
		return `${handedTo(connection)} ${where}, where they see what you asked and do it in the tab. Nothing can be done in this task’s tabs until it is given back, and one left unused for 30 minutes is closed, the sign-ins kept; other tasks go on in theirs meanwhile. Once they say they are done, read the page with browser_read and go on from it as they left it.`;
	});

/** `browser_close {}`: the tabs the task holds closed, what the browser holds saved; a tab of a task above it left to that task. */
export const runBrowserClose: NativeToolRunner = ({caller, connection}) =>
	Do(async ($) => {
		const {closed, ofTasksAbove} = $(await closeForTask(connection, caller.taskId));
		const above = ofTasksAbove === 0 ? '' : ` The tab it works in is the task above it’s, left open for that task to close.`;
		if (closed === 0) {
			return `This task had no tab of its own open in this profile’s browser.${above}`;
		}
		return `Closed this task’s ${closed === 1 ? 'tab' : `${closed} tabs`}, keeping the sign-ins in the profile.${above}`;
	});

import {Err, Ok, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';

import {liveTabPage} from '../../connections/connection-page';
import type {StoredConnectionRow} from '../../connections/managed';
import {blobLines, ownerOf, storeBlob} from '../../blobs/blobs';
import type {TaskCaller} from '../../agent-side/tools';
import type {NativeToolRunner} from '../tool';
import {act, type Step} from './act';
import {DEFAULT_EVENTS, devtoolsOf, type DevtoolsRequest, PROTOCOL_NAME, runCommand, runDownload, runScript, type Store, type Watch} from './devtools';
import {addressOf, goTo, readPage, wholeAddress} from './page';
import {screenshotPage} from './screenshot';
import {closeAgentsTab, handOverTab, inAgentsTab, inNewTab, type AgentTab} from './sessions';
import type {TabUser} from './waiting';

/**
 * A browser profile's tools, each run in a tab of the caller's agent by the tab's id (sessions.ts):
 * `browser_open` opens a new tab at a page, answering with its id, or goes on in one; `browser_read`
 * reads a tab's page again; `browser_screenshot` makes a picture of it a blob; `browser_click`,
 * `browser_type` and `browser_select` act on it by an element's ref (act.ts); `browser_devtools`
 * and `browser_evaluate` send it any DevTools command or run a script in it, watching what follows,
 * and `browser_download` downloads a file as it would load it, into a blob (devtools.ts);
 * `browser_hand_over` gives the tab to the person for a step only they can do; `browser_close` closes it. Each answers
 * with text, the page as an outline (page.ts), under the tab's id. A tab left asleep is opened again
 * at its page by the next use, which says so. The person may take any tab at any time; each tool on
 * it is refused till they give it back, and the built-in agent's thread waiting on it is told as they
 * do (waiting.ts).
 */

const tabSchema = z.string().trim().min(1, 'give the tab’s id, as browser_open answered with it');
const openSchema = z.object({url: z.string().optional(), tab: tabSchema.optional()});
const readSchema = z.object({tab: tabSchema, part: z.number().int().positive().optional()});
const screenshotSchema = z.object({tab: tabSchema, whole: z.boolean().optional()});
// A ref as the outline prints it, a number, or the same written as text.
const refSchema = z.coerce.number().int().positive();
const clickSchema = z.object({tab: tabSchema, ref: refSchema});
const typeSchema = z.object({tab: tabSchema, ref: refSchema, text: z.string(), submit: z.boolean().optional()});
const selectSchema = z.object({tab: tabSchema, ref: refSchema, option: z.string()});
const handOverSchema = z.object({tab: tabSchema, reason: z.string().trim().min(1, 'say what is ready and what the person is asked to do').max(1000)});
const closeSchema = z.object({tab: tabSchema});
const protocolName = (what: string) => z.string().trim().regex(PROTOCOL_NAME, `give ${what} as the protocol names it, Domain.name, such as Network.getResponseBody`);
const watchSchema = z.object({
	events: z.array(protocolName('each event')).min(1).max(50).optional(),
	ms: z.number().int().min(0).max(30_000).optional(),
	bodies: z.string().trim().min(1).optional(),
});
const saveSchema = z.object({field: z.string().trim().min(1).optional(), name: z.string().trim().min(1).max(200).optional()});
const devtoolsSchema = z.object({
	tab: tabSchema,
	method: protocolName('method').optional(),
	params: z.record(z.string(), z.json()).optional(),
	watch: watchSchema.optional(),
	save: saveSchema.optional(),
});
const downloadSchema = z.object({tab: tabSchema, url: z.string().trim().min(1, 'give the address of the file to download'), name: z.string().trim().min(1).max(200).optional()});
const evaluateSchema = z.object({tab: tabSchema, script: z.string().min(1, 'give the script to run'), watch: watchSchema.optional(), save: saveSchema.optional()});

// How long a watch lasts where it isn't told.
const WATCH_MS = 3_000;

// Who uses the tab: the caller's agent, and its task, by which its thread is found where it has one,
// to be told when the person is done with a tab it waits on.
function userOf(caller: TaskCaller): TabUser {
	return {agentId: caller.agent.agentId, taskId: caller.taskId};
}

// The params as the tool's schema has them, or what is wrong with them.
function readParams<T>(tool: string, takes: string, schema: z.ZodType<T>, params: Record<string, unknown>): Result<T, ApiError> {
	return parseSchema(schema, params).mapErr((error) => ApiErr.validationError(`${tool} takes ${takes}: ${error.kind === 'parse_error' ? error.message : ''}`));
}

// What a tab opened again says first: why its page may not be as the agent left it.
function wokeNote(tab: AgentTab): string {
	return `Tab ${tab.browser.id} had no browser any more, as one left unused for 5 minutes is put to sleep, so it was opened again just now at the page it was at, signed in: what was typed into it and its history are gone.`;
}

// The page answered under the tab's id, after why it was opened again where it was, or what else
// the agent is told of the tab first.
function underTab(tab: AgentTab, page: string, note: string | null = null): string {
	const notes = [...(tab.woke ? [wokeNote(tab)] : []), ...(note === null ? [] : [note])];
	return [`Tab: ${tab.browser.id}`, ...notes, page].join('\n');
}

// The page read in the tab, the part asked for, under the tab's id: noted as read, so its refs are
// the agent's to act on.
async function readTab(tab: AgentTab, part: number, note: string | null = null): Promise<Result<string, ApiError>> {
	const page = await readPage(tab.page, part);
	if (page.isErr()) {
		return page;
	}
	const read = await tab.read();
	return read.isErr() ? read : Ok(underTab(tab, page.value, note));
}

// Where the person can watch a new tab live, said once, as it opens: the link to send them where
// they should see what the agent does. Nothing where the server has no address of its own.
function watchNote(orgSlug: string, connection: StoredConnectionRow, tabId: string): string | null {
	const link = liveTabPage(orgSlug, connection.id, tabId);
	return link === null ? null : `The person can watch this tab at ${link}, and take it over there: send them the link where they should see what you do.`;
}

const NEW_TAB_NEEDS_URL =
	'browser_open without tab opens a new tab, on no page: give url, the whole address of the page to open, such as https://example.org/orders. To go on in a tab you have, give its id as tab.';

/**
 * `browser_open {url?, tab?}`: without `tab`, a new tab at the page asked for; with it, the tab gone
 * on in to the page asked for, or without `url` its page again; answered with the page under the
 * tab's id.
 */
export const runBrowserOpen: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {url, tab} = $(readParams('browser_open', 'url, and tab where going on in one', openSchema, params));
		if (tab !== undefined) {
			return $(
				await inAgentsTab(connection, userOf(caller), tab, async (opened) => {
					const went = url === undefined ? Ok(undefined) : await goTo(opened.page, url);
					return went.isErr() ? went : await readTab(opened, 1);
				}),
			);
		}
		// An address that is no web page's is refused before a tab is opened for it. Only a whole one
		// opens one: a new tab is at no page, for a path to go on from.
		const whole = url === undefined ? null : $(wholeAddress(url));
		if (url === undefined || whole === null) {
			return $(Err(ApiErr.validationError(NEW_TAB_NEEDS_URL)));
		}
		return $(
			await inNewTab(connection, userOf(caller), async (opened) => {
				const went = await goTo(opened.page, url);
				return went.isErr() ? went : await readTab(opened, 1, watchNote(caller.agent.orgSlug, connection, opened.browser.id));
			}),
		);
	});

/** `browser_read {tab, part?}`: the page the tab is at, the part asked for. */
export const runBrowserRead: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {tab, part = 1} = $(readParams('browser_read', 'tab, and part where wanted', readSchema, params));
		return $(await inAgentsTab(connection, userOf(caller), tab, (opened) => readTab(opened, part)));
	});

// A screenshot's name: the host of its page, Screenshot for a page with none, and when it was
// taken, to the second, in UTC.
function screenshotName(url: string, at: Date): string {
	const host = URL.canParse(url) ? new URL(url).hostname : '';
	const stamp = at.toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '.');
	return `${host || 'Screenshot'} ${stamp}.png`;
}

/** `browser_screenshot {tab, whole?}`: a picture of the page the tab is at, as a blob. */
export const runBrowserScreenshot: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {tab, whole = false} = $(readParams('browser_screenshot', 'tab, and whole where wanted', screenshotSchema, params));
		const {shot, woke} = $(
			await inAgentsTab(connection, userOf(caller), tab, async (opened) => (await screenshotPage(opened.page, whole)).map((taken) => ({shot: taken, woke: opened.woke ? wokeNote(opened) : null}))),
		);
		const blob = $(await storeFor(caller)({name: screenshotName(shot.url, new Date()), type: 'image/png'}, new Blob([shot.png]).stream()));
		const what = whole ? 'the whole page' : 'the page as the tab’s window shows it';
		return [...(woke === null ? [] : [woke]), `Took a screenshot of ${what}: “${shot.title}”, ${shot.url}.`, ...blobLines(blob)].join('\n');
	});

// The step done on the page the tab is at, and the page after. In a tab opened again since the
// agent last read it, or given back by the person, the refs it has are of a page gone or changed,
// which may name other elements now, so nothing is done.
function actOnPage(connection: StoredConnectionRow, user: TabUser, tab: string, step: Step): Promise<Result<string, ApiError>> {
	return inAgentsTab(connection, user, tab, async (opened) => {
		if (opened.woke) {
			return Err(ApiErr.conflict(`${wokeNote(opened)} Its refs are new, so nothing was done: read it with browser_read, then act on the refs it answers with.`));
		}
		if (opened.unread) {
			return Err(
				ApiErr.conflict(
					`Tab ${opened.browser.id} was opened again, or was the person’s, since you last read its page, so its refs may name other elements now and nothing was done: read it with browser_read, then act on the refs it answers with.`,
				),
			);
		}
		return (await act(opened.page, step, opened.follow)).map((page) => underTab(opened, page));
	});
}

/** `browser_click {tab, ref}`: the element clicked, and the page after. */
export const runBrowserClick: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {tab, ref} = $(readParams('browser_click', 'tab and ref', clickSchema, params));
		return $(await actOnPage(connection, userOf(caller), tab, {kind: 'click', ref}));
	});

/** `browser_type {tab, ref, text, submit?}`: the field holding `text`, Enter pressed after with `submit`, and the page after. */
export const runBrowserType: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {tab, ref, text, submit = false} = $(readParams('browser_type', 'tab, ref and text, and submit where wanted', typeSchema, params));
		return $(await actOnPage(connection, userOf(caller), tab, {kind: 'type', ref, text, submit}));
	});

/** `browser_select {tab, ref, option}`: the option chosen in the list, and the page after. */
export const runBrowserSelect: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {tab, ref, option} = $(readParams('browser_select', 'tab, ref and option', selectSchema, params));
		return $(await actOnPage(connection, userOf(caller), tab, {kind: 'select', ref, option}));
	});

// The watch asked for, the network and the console where no events are named, or none.
function watchOf(watch: z.infer<typeof watchSchema> | undefined): Watch | null {
	if (watch === undefined) {
		return null;
	}
	return {events: watch.events ?? DEFAULT_EVENTS, ms: watch.ms ?? WATCH_MS, bodies: watch.bodies ?? null};
}

// Saving what a stream gives as a blob of the caller's agent.
function storeFor(caller: TaskCaller): Store {
	return (file, body) => storeBlob(ownerOf(caller.agent), file, body);
}

/**
 * `browser_devtools {tab, method?, params?, watch?, save?}`: a DevTools command sent to the tab's
 * page, what it answered, a string of it saved as a blob where asked, and the events watched for a
 * window after; only a watch where no method is given.
 */
export const runBrowserDevtools: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const asked = $(readParams('browser_devtools', 'tab, and method, params, watch and save where wanted', devtoolsSchema, params));
		if (asked.method === undefined && asked.watch === undefined) {
			return $(Err(ApiErr.validationError('browser_devtools takes a method to send, a watch to record events, or both.')));
		}
		if (asked.save !== undefined && (asked.method === undefined || asked.save.field === undefined)) {
			return $(Err(ApiErr.validationError('save takes the field of the answer to save, such as content, and needs a method to answer it.')));
		}
		const save = asked.save?.field === undefined ? null : {field: asked.save.field, name: asked.save.name ?? null};
		const request: DevtoolsRequest = {method: asked.method ?? null, params: asked.params ?? {}, watch: watchOf(asked.watch), save};
		return $(
			await inAgentsTab(connection, userOf(caller), asked.tab, async (opened) => {
				const session = await devtoolsOf(opened.page);
				if (session.isErr()) {
					return session;
				}
				return (await runCommand(session.value, request, storeFor(caller))).map((text) => underTab(opened, text));
			}),
		);
	});

/**
 * `browser_evaluate {tab, script, watch?, save?}`: the script run in the tab's page as its console
 * runs one, what it answered, a string of it saved as a blob where asked, and the events watched
 * for a window after.
 */
export const runBrowserEvaluate: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const asked = $(readParams('browser_evaluate', 'tab and script, and watch and save where wanted', evaluateSchema, params));
		const request = {watch: watchOf(asked.watch), save: asked.save === undefined ? null : {field: '', name: asked.save.name ?? null}};
		return $(
			await inAgentsTab(connection, userOf(caller), asked.tab, async (opened) => {
				const session = await devtoolsOf(opened.page);
				if (session.isErr()) {
					return session;
				}
				return (await runScript(session.value, asked.script, request, storeFor(caller))).map((text) => underTab(opened, text));
			}),
		);
	});

/**
 * `browser_download {tab, url, name?}`: the file at the address, whole or a path of the tab's page,
 * downloaded as the page would load it and streamed into a blob of the agent's.
 */
export const runBrowserDownload: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const asked = $(readParams('browser_download', 'tab and url, and name where wanted', downloadSchema, params));
		return $(
			await inAgentsTab(connection, userOf(caller), asked.tab, (opened) =>
				Do(async ($$) => {
					const url = $$(addressOf(asked.url, opened.page.url()));
					const session = $$(await devtoolsOf(opened.page));
					return underTab(opened, $$(await runDownload(session, url, asked.name ?? null, storeFor(caller))));
				}),
			),
		);
	});

/**
 * `browser_hand_over {tab, reason}`: the tab handed to the person for a step only they can do, and
 * the link that opens it for them, its live view over the profile's page.
 */
export const runBrowserHandOver: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {tab, reason} = $(readParams('browser_hand_over', 'tab and reason', handOverSchema, params));
		const told = $(await handOverTab(connection, userOf(caller), tab, reason));
		const link = liveTabPage(caller.agent.orgSlug, connection.id, tab);
		const where =
			link === null
				? 'Tell them to open “My browser” among their connections in Personal Agent Proxy, and the tab waiting for them there'
				: `Send them this link, which opens the tab for them: ${link}`;
		const after = told
			? 'You are told when they give it back, skip it or close the tab, even after your turn ends, so there is no need to wait: go on with what doesn’t need the tab, or end your turn with the link and what they are to do. Once told, read it with browser_read and go on from it as they left it.'
			: 'Once they say they are done, read it with browser_read and go on from it as they left it.';
		return `Tab ${tab} is the person’s now, at the page it was at. ${where}, where they see what you asked and do it in the tab. Nothing can be done in it until they give it back; left unused for 5 minutes it is put to sleep, still theirs, and opens again at its page when they come to it. ${after}`;
	});

/** `browser_close {tab}`: the tab closed, what its browser changed of the sign-ins saved. */
export const runBrowserClose: NativeToolRunner = ({caller, connection, params}) =>
	Do(async ($) => {
		const {tab} = $(readParams('browser_close', 'tab', closeSchema, params));
		if (!$(await closeAgentsTab(connection, userOf(caller), tab))) {
			return `There is no tab ${tab} of yours open in this profile’s browser: nothing was closed.`;
		}
		return `Closed tab ${tab}, keeping the sign-ins in the profile.`;
	});

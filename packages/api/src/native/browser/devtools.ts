import {setTimeout as sleep} from 'node:timers/promises';

import type {Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, apiErrorMessage, Do} from '@proxy/utils';
import {BROWSER_PAGE_CHARACTERS} from '@proxy/integrations';

import {type AgentBlob, type BlobFile, blobLines} from '../../blobs/blobs';
import {bounded, unreachable} from './cdp';

/**
 * The developer tools of a tab's page, for an agent allowed them: any command of the Chrome
 * DevTools Protocol sent to the page by its name, a script run in the page, and, for a window after
 * either, the events asked for recorded as they come, with the bodies of the responses asked for
 * saved as blobs. A session of its own each call, as nothing is held between calls (cdp.ts): what
 * the browser keeps itself is there on the next, as the console's messages so far, which it sends
 * again to a session that enables Runtime, and what the page loaded, for Page.getResourceContent.
 * A file of any size is downloaded as the page would load it and streamed into a blob, never whole
 * in memory.
 * Nothing is hidden from it: frames, cookies and every header are the page's to inspect.
 */

const jsonSchema = z.json();
export type Json = z.infer<typeof jsonSchema>;

/** A tab's DevTools session, as the agent drives it: any command, any event, by its name. */
export type DevtoolsSession = {
	send(method: string, params?: Record<string, Json>): Promise<object>;
	on(event: string, listener: (params: object) => void): void;
	detach(): Promise<void>;
};

/** Saves what the stream gives as a blob of the agent's. */
export type Store = (file: BlobFile, body: ReadableStream<Uint8Array>) => Promise<Result<AgentBlob, ApiError>>;

/** Events recorded for `ms` after the command, the bodies of the responses whose address holds `bodies` ('*' every one) saved. */
export type Watch = {events: string[]; ms: number; bodies: string | null};

/** A string of the command's answer saved as a blob: the field it is in, by a dotted path, and the file's name. */
export type Save = {field: string; name: string | null};

/** What the agent asked: a command with its params, or only a watch; a script is a command too. */
export type DevtoolsRequest = {method: string | null; params: Record<string, Json>; watch: Watch | null; save: Save | null};

/** What a watch records where it isn't told which events: the network, and the console. */
export const DEFAULT_EVENTS = [
	'Network.requestWillBeSent',
	'Network.responseReceived',
	'Network.loadingFinished',
	'Network.loadingFailed',
	'Runtime.consoleAPICalled',
	'Runtime.exceptionThrown',
	'Log.entryAdded',
];

// How long a command may take, a script's promise included, before it is given up.
const COMMAND_MS = 30_000;

// The most events kept from one watch, and responses' bodies saved; how long saving them may take.
const MAX_EVENTS = 2_000;
const MAX_BODIES = 20;
const BODIES_MS = 30_000;

// How much of one response, and of all of them, the browser keeps for Network.getResponseBody: its
// own defaults drop a response past about 20 MB.
const RESOURCE_BUFFER_BYTES = 50 * 1024 * 1024;
const TOTAL_BUFFER_BYTES = 200 * 1024 * 1024;

// How much of a download is read from the browser at a time.
const CHUNK_BYTES = 4 * 1024 * 1024;

// How much of a command's answer, or of the events, is written out; the whole is a blob beyond it.
const SHOWN_CHARACTERS = BROWSER_PAGE_CHARACTERS;

// A command's or an event's name, Domain.name, as the protocol spells them.
export const PROTOCOL_NAME = /^[A-Z][A-Za-z]*\.[a-z][A-Za-z]*$/;

type Recorded = {method: string; params: object};
type SavedBody = {url: string; saved: Result<AgentBlob, string>};

// What went wrong, in words, for a line of the answer.
function said(error: ApiError): string {
	return apiErrorMessage(error) ?? error.kind.replaceAll('_', ' ');
}

// What the browser said of a command it refused, or that it took too long: its first line, without
// Playwright's name for the call or the protocol's for the error.
function refused(method: string, cause: Error): ApiError {
	const {message} = cause;
	if (message.startsWith('No answer within')) {
		return ApiErr.providerUnreachable(cause, `${method} had no answer within ${COMMAND_MS / 1000} seconds, so it was given up.`);
	}
	const first = (message.split('\n')[0] ?? '').replace(/^(cdpSession\.)?send:\s*/, '').replace(/^Protocol error \([^)]*\):\s*/, '');
	return ApiErr.validationError(`${method} failed: ${first}`);
}

async function sendCommand(session: DevtoolsSession, method: string, params: Record<string, Json>): Promise<Result<object, ApiError>> {
	const sent = await Result.wrapAsync<object, Error>(() => bounded(session.send(method, params), COMMAND_MS));
	return sent.mapErr((cause) => refused(method, cause));
}

// The domains that only enable once another is: CSS and Overlay work on DOM's nodes.
const NEEDS: Record<string, string[]> = {CSS: ['DOM'], Overlay: ['DOM']};

// Enables the domain on the session, and what it needs first, as every call's session is new and
// most commands answer that their domain isn't enabled till it is. A domain with no enable of its
// own, as Target, or one already enabled, is used as it is. Network keeps responses up to 50 MB.
async function enable(session: DevtoolsSession, domain: string): Promise<void> {
	for (const each of [...(NEEDS[domain] ?? []), domain]) {
		const params: Record<string, Json> = each === 'Network' ? {maxResourceBufferSize: RESOURCE_BUFFER_BYTES, maxTotalBufferSize: TOTAL_BUFFER_BYTES} : {};
		await sendCommand(session, `${each}.enable`, params);
	}
}

// A file's name for what was at `url`: the last part of its path, or its host.
function nameOf(url: string): string {
	if (!URL.canParse(url)) {
		return 'Response';
	}
	const address = new URL(url);
	return (
		address.pathname
			.split('/')
			.filter((part) => part !== '')
			.at(-1) ?? address.hostname
	);
}

const bodySchema = z.object({body: z.string(), base64Encoded: z.boolean()});
const responseSchema = z.object({requestId: z.string(), response: z.object({url: z.string(), mimeType: z.string()})});
const finishedSchema = z.object({requestId: z.string()});

function bytesOf(text: string, base64: boolean): Uint8Array<ArrayBuffer> {
	return base64 ? new Uint8Array(Buffer.from(text, 'base64')) : new TextEncoder().encode(text);
}

function streamOf(bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> {
	return new Blob([bytes]).stream();
}

// The body of the response `requestId`, saved as a blob, or why it wasn't.
async function saveBody(session: DevtoolsSession, store: Store, requestId: string, response: {url: string; mimeType: string}): Promise<SavedBody> {
	const answered = await sendCommand(session, 'Network.getResponseBody', {requestId});
	if (answered.isErr()) {
		return {url: response.url, saved: Err(said(answered.error))};
	}
	const body = bodySchema.safeParse(answered.value);
	if (!body.success) {
		return {url: response.url, saved: Err('the browser answered with no body')};
	}
	const stored = await store({name: nameOf(response.url), type: response.mimeType}, streamOf(bytesOf(body.data.body, body.data.base64Encoded)));
	return {url: response.url, saved: stored.mapErr(said)};
}

/** What a watch has recorded so far. */
type Recorder = {events: Recorded[]; dropped: number; bodies: Array<Promise<SavedBody>>; bodiesSkipped: number};

// Records the events asked for as they come, and saves the bodies of the responses asked for as
// each finishes loading, while the session lasts; then enables each domain they are of, which some
// answer by sending what they have so far, as Runtime the console's messages.
async function startWatch(session: DevtoolsSession, store: Store, watch: Watch): Promise<Recorder> {
	const recorder: Recorder = {events: [], dropped: 0, bodies: [], bodiesSkipped: 0};
	for (const event of watch.events) {
		session.on(event, (params) => {
			if (recorder.events.length >= MAX_EVENTS) {
				recorder.dropped += 1;
				return;
			}
			recorder.events.push({method: event, params});
		});
	}
	const domains = new Set(watch.events.map((event) => event.split('.')[0] ?? ''));
	const {bodies} = watch;
	if (bodies !== null) {
		domains.add('Network');
		const responses = new Map<string, {url: string; mimeType: string}>();
		session.on('Network.responseReceived', (params) => {
			const received = responseSchema.safeParse(params);
			if (received.success && (bodies === '*' || received.data.response.url.includes(bodies))) {
				responses.set(received.data.requestId, received.data.response);
			}
		});
		session.on('Network.loadingFinished', (params) => {
			const finished = finishedSchema.safeParse(params);
			const response = finished.success ? responses.get(finished.data.requestId) : undefined;
			if (!finished.success || response === undefined) {
				return;
			}
			if (recorder.bodies.length >= MAX_BODIES) {
				recorder.bodiesSkipped += 1;
				return;
			}
			recorder.bodies.push(saveBody(session, store, finished.data.requestId, response));
		});
	}
	for (const domain of domains) {
		await enable(session, domain);
	}
	return recorder;
}

// `text`, where it is no longer than is shown, or as much of it as is, whole lines, and a blob of all of it.
async function shownOrStored(text: string, name: string, type: string, store: Store): Promise<Result<string, ApiError>> {
	if (text.length <= SHOWN_CHARACTERS) {
		return Ok(text);
	}
	const blob = await store({name, type}, streamOf(new TextEncoder().encode(text)));
	if (blob.isErr()) {
		return blob;
	}
	const lines = text.split('\n');
	const shown: string[] = [];
	let length = 0;
	for (const line of lines) {
		if (length + line.length + 1 > SHOWN_CHARACTERS) {
			break;
		}
		shown.push(line);
		length += line.length + 1;
	}
	const cut = shown.length === 0 ? text.slice(0, SHOWN_CHARACTERS) : shown.join('\n');
	return Ok(
		[
			`${text.length.toLocaleString('en-US')} characters, so only the first ${cut.length.toLocaleString('en-US')} are written here; all of it is in this blob, which pap.download(blob) fetches into a shell:`,
			...blobLines(blob.value),
			cut,
			'…',
		].join('\n'),
	);
}

// How many of each event, the most first.
function tally(events: Recorded[]): string {
	const counts = new Map<string, number>();
	for (const {method} of events) {
		counts.set(method, (counts.get(method) ?? 0) + 1);
	}
	return [...counts]
		.sort((a, b) => b[1] - a[1])
		.map(([method, count]) => `${method} ×${count}`)
		.join(', ');
}

// What the watch recorded, as text: how many of which events, then each, one JSON object a line, and the bodies saved.
async function watched(recorder: Recorder, watch: Watch, store: Store): Promise<Result<string[], ApiError>> {
	return Do(async ($) => {
		const seconds = `${watch.ms / 1000} second${watch.ms === 1000 ? '' : 's'}`;
		const lines: string[] = [];
		if (recorder.events.length === 0) {
			lines.push(`Watched for ${seconds}: none of ${watch.events.join(', ')} came.`);
		}
		if (recorder.events.length > 0) {
			const dropped = recorder.dropped === 0 ? '' : ` ${recorder.dropped.toLocaleString('en-US')} more came after the first ${MAX_EVENTS.toLocaleString('en-US')}, which were not kept.`;
			lines.push(`Watched for ${seconds}: ${recorder.events.length.toLocaleString('en-US')} events (${tally(recorder.events)}), one JSON object a line, as they came.${dropped}`);
			const each = recorder.events.map((event) => JSON.stringify(event)).join('\n');
			lines.push($(await shownOrStored(each, 'events.ndjson', 'application/x-ndjson', store)));
		}
		if (watch.bodies === null) {
			return lines;
		}
		const settled = await Result.wrapAsync(() => bounded(Promise.all(recorder.bodies), BODIES_MS));
		const saved = settled.unwrapOr(null);
		if (saved === null) {
			lines.push(`The responses’ bodies took longer than ${BODIES_MS / 1000} seconds to save, so none are given.`);
			return lines;
		}
		if (saved.length === 0) {
			lines.push(`No response whose address ${watch.bodies === '*' ? 'is any' : `holds “${watch.bodies}”`} finished loading while watched, so no body was saved.`);
			return lines;
		}
		lines.push(`Bodies of responses saved as blobs, each a file passed between tools for a day:`);
		for (const body of saved) {
			lines.push(body.saved.isOk() ? `- ${body.url}: ${blobLines(body.saved.value).join(', ')}` : `- ${body.url}: not saved, ${body.saved.error}`);
		}
		if (recorder.bodiesSkipped > 0) {
			lines.push(`${recorder.bodiesSkipped} more finished loading after the first ${MAX_BODIES}, whose bodies were not saved: give bodies a part of the address of the ones you want.`);
		}
		return lines;
	});
}

// The value at the dotted `path` of `value`.
function fieldAt(value: Json, path: string): Json | undefined {
	let at: Json | undefined = value;
	for (const key of path.split('.')) {
		if (at === null || at === undefined || typeof at !== 'object') {
			return undefined;
		}
		at = Array.isArray(at) ? at[Number(key)] : at[key];
	}
	return at;
}

// The string at `save.field` of the command's answer saved as a blob: as bytes written in base64,
// as the protocol writes them, unless the answer says beside it that it isn't (base64Encoded).
async function saveField(answer: object, save: Save, method: string, store: Store): Promise<Result<string[], ApiError>> {
	return Do(async ($) => {
		const read = jsonSchema.safeParse(answer);
		const value = read.success ? fieldAt(read.data, save.field) : undefined;
		if (typeof value !== 'string') {
			return $(Err(ApiErr.validationError(`${method} answered with no string at ${save.field} to save: give save.field the dotted path of one, such as content, body or data.`)));
		}
		const parent = save.field.split('.').slice(0, -1).join('.');
		const flag = read.success ? fieldAt(read.data, parent === '' ? 'base64Encoded' : `${parent}.base64Encoded`) : undefined;
		const blob = $(await store({name: save.name ?? `${method} ${save.field}`, type: null}, streamOf(bytesOf(value, flag !== false))));
		return [`Saved ${save.field} as a blob, a file passed between tools for a day:`, ...blobLines(blob)];
	});
}

/** Opens a DevTools session of the tab's page, for one call. */
export async function devtoolsOf(page: Page): Promise<Result<DevtoolsSession, ApiError>> {
	const session = await Result.wrapAsync(() => bounded(page.context().newCDPSession(page)));
	return session.mapErr(unreachable);
}

// What `run` answered with the session open, and what the watch saw from just before it to `ms`
// after; the session closed after, whatever happened.
function withWatch(session: DevtoolsSession, request: DevtoolsRequest, store: Store, run: () => Promise<Result<string[], ApiError>>): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const recorder = request.watch === null ? null : await startWatch(session, store, request.watch);
		const ran = await run();
		if (ran.isOk() && request.watch !== null && recorder !== null) {
			await sleep(request.watch.ms);
		}
		const seen = ran.isOk() && request.watch !== null && recorder !== null ? await watched(recorder, request.watch, store) : Ok([]);
		await Result.wrapAsync(() => bounded(session.detach()));
		return [...$(ran), ...$(seen)].join('\n');
	});
}

/** The command sent to the tab's page, or none with only a watch, what it answered, and what was watched. */
export function runCommand(session: DevtoolsSession, request: DevtoolsRequest, store: Store): Promise<Result<string, ApiError>> {
	return withWatch(session, request, store, () =>
		Do(async ($) => {
			const {method, save} = request;
			if (method === null) {
				return [];
			}
			const [domain = '', command = ''] = method.split('.');
			if (command !== 'enable' && command !== 'disable') {
				await enable(session, domain);
			}
			const answer = $(await sendCommand(session, method, request.params));
			const written = JSON.stringify(answer, null, 1);
			const shown = written === '{}' ? `${method} answered with nothing.` : `${method} answered:\n${$(await shownOrStored(written, `${method}.json`, 'application/json', store))}`;
			return [shown, ...(save === null ? [] : $(await saveField(answer, save, method, store)))];
		}),
	);
}

const evaluatedSchema = z.object({
	result: z.object({type: z.string(), subtype: z.string().optional(), value: z.json().optional(), unserializableValue: z.string().optional(), description: z.string().optional()}),
	exceptionDetails: z.object({text: z.string(), exception: z.object({description: z.string().optional()}).optional()}).optional(),
});

type Evaluated = z.infer<typeof evaluatedSchema>;

// What a script answered, as the agent reads it: a string as it is, anything else as JSON.
function answerOf(result: Evaluated['result']): string {
	if (result.type === 'string' && typeof result.value === 'string') {
		return `The script answered a string of ${result.value.length.toLocaleString('en-US')} characters:\n${result.value}`;
	}
	if (result.unserializableValue !== undefined) {
		return `The script answered ${result.unserializableValue}.`;
	}
	if (result.value === undefined) {
		return result.type === 'undefined' ? 'The script answered nothing (undefined).' : `The script answered ${result.description ?? result.type}, which isn’t JSON.`;
	}
	return `The script answered:\n${JSON.stringify(result.value, null, 1)}`;
}

const DATA_URL = /^data:([^;,]*)((?:;[^;,=]+=[^;,]*)*)(;base64)?,(.*)$/s;

// A string a script answered saved as a blob: the bytes of a data: URL, as a FileReader writes a
// fetched Blob, or the text itself.
async function saveAnswer(value: string, name: string | null, store: Store): Promise<Result<string[], ApiError>> {
	const data = DATA_URL.exec(value);
	const type = data === null ? 'text/plain' : data[1] || null;
	const bytes = data === null ? new TextEncoder().encode(value) : data[3] === undefined ? new TextEncoder().encode(decodeURIComponent(data[4] ?? '')) : bytesOf(data[4] ?? '', true);
	const blob = await store({name: name ?? 'Script answer', type}, streamOf(bytes));
	return blob.map((saved) => [`Saved ${data === null ? 'the text' : 'the data: URL’s bytes'} as a blob, a file passed between tools for a day:`, ...blobLines(saved)]);
}

/**
 * The script run in the tab's page, as the console runs it: top-level await allowed, a promise
 * awaited, as a person's gesture; what it answered, saved as a blob where asked, and what was watched.
 */
export function runScript(session: DevtoolsSession, script: string, request: Omit<DevtoolsRequest, 'method' | 'params'>, store: Store): Promise<Result<string, ApiError>> {
	const params = {expression: script, awaitPromise: true, returnByValue: true, replMode: true, userGesture: true, generatePreview: false};
	return withWatch(session, {...request, method: 'Runtime.evaluate', params}, store, () =>
		Do(async ($) => {
			const answered = evaluatedSchema.safeParse($(await sendCommand(session, 'Runtime.evaluate', params)));
			if (!answered.success) {
				return $(Err(ApiErr.providerUnreachable(answered.error, 'The browser’s answer to the script could not be read.')));
			}
			const {result, exceptionDetails} = answered.data;
			if (exceptionDetails !== undefined) {
				// Where, by its stack: the line Chrome gives beside it is off by one for a script run as the console runs it.
				return [`The script threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`];
			}
			const {save} = request;
			if (save === null) {
				return [$(await shownOrStored(answerOf(result), 'Script answer.txt', 'text/plain', store))];
			}
			if (typeof result.value !== 'string') {
				return $(Err(ApiErr.validationError('save keeps a string the script answers, a data: URL or text, and it answered none: answer one, as a FileReader’s readAsDataURL of a fetched Blob.')));
			}
			return [`The script answered a string of ${result.value.length.toLocaleString('en-US')} characters.`, ...$(await saveAnswer(result.value, save.name, store))];
		}),
	);
}

const frameTreeSchema = z.object({frameTree: z.object({frame: z.object({id: z.string()})})});
const loadedSchema = z.object({
	resource: z.object({
		success: z.boolean(),
		httpStatusCode: z.number().optional(),
		netErrorName: z.string().optional(),
		stream: z.string().optional(),
		headers: z.record(z.string(), z.string()).optional(),
	}),
});
const chunkSchema = z.object({data: z.string(), base64Encoded: z.boolean().optional(), eof: z.boolean()});

// The browser's stream `handle` as bytes, read a chunk at a time as the blob takes them, and closed
// once read, failed or given up.
function readStream(session: DevtoolsSession, handle: string): ReadableStream<Uint8Array> {
	const close = () => sendCommand(session, 'IO.close', {handle});
	return new ReadableStream<Uint8Array>({
		pull: async (controller) => {
			const read = await sendCommand(session, 'IO.read', {handle, size: CHUNK_BYTES});
			const chunk = read.isOk() ? chunkSchema.safeParse(read.value) : null;
			if (chunk === null || !chunk.success) {
				await close();
				controller.error(new Error(read.isErr() ? said(read.error) : 'The browser’s answer to reading the download could not be read.'));
				return;
			}
			if (chunk.data.data !== '') {
				controller.enqueue(bytesOf(chunk.data.data, chunk.data.base64Encoded === true));
			}
			if (chunk.data.eof) {
				await close();
				controller.close();
			}
		},
		cancel: async () => {
			await close();
		},
	});
}

// A header's value by its name, in any case.
function headerOf(headers: Record<string, string> | undefined, name: string): string | null {
	const found = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name);
	return found?.[1] ?? null;
}

/**
 * The file at `url` downloaded as the tab's page would load it, with its cookies and no CORS in the
 * way, and streamed into a blob named `name`, or for the last part of its address, of the type its
 * server says: as large as a blob may be, read from the browser a chunk at a time.
 */
export function runDownload(session: DevtoolsSession, url: string, name: string | null, store: Store): Promise<Result<string, ApiError>> {
	return withWatch(session, {method: null, params: {}, watch: null, save: null}, store, () =>
		Do(async ($) => {
			await enable(session, 'Network');
			const tree = frameTreeSchema.safeParse($(await sendCommand(session, 'Page.getFrameTree', {})));
			if (!tree.success) {
				return $(Err(ApiErr.providerUnreachable(tree.error, 'The page’s frame could not be found to download from.')));
			}
			const options = {disableCache: false, includeCredentials: true};
			const loaded = loadedSchema.safeParse($(await sendCommand(session, 'Network.loadNetworkResource', {frameId: tree.data.frameTree.frame.id, url, options})));
			if (!loaded.success) {
				return $(Err(ApiErr.providerUnreachable(loaded.error, `The browser’s answer to loading ${url} could not be read.`)));
			}
			const {resource} = loaded.data;
			const {stream, httpStatusCode: status} = resource;
			if (!resource.success || stream === undefined || (status !== undefined && status >= 400)) {
				if (stream !== undefined) {
					await sendCommand(session, 'IO.close', {handle: stream});
				}
				// Chrome names a refusal by its server net::ERR_HTTP_RESPONSE_CODE_FAILURE: its status says more.
				const refusedBy = status !== undefined && status >= 400 ? `its server answered HTTP ${status}` : null;
				const why = refusedBy ?? resource.netErrorName ?? 'the browser could not load it';
				return $(Err(ApiErr.validationError(`${url} could not be downloaded: ${why}.`)));
			}
			const type = headerOf(resource.headers, 'content-type')?.split(';')[0]?.trim() ?? null;
			const blob = $(await store({name: name ?? nameOf(url), type}, readStream(session, stream)));
			return [`Downloaded ${url} as a blob, a file passed between tools for a day:`, ...blobLines(blob)];
		}),
	);
}

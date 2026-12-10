import {Err, Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, type FetchError, parseSchema} from '@proxy/utils';
import {jsonValueSchema, type JsonValue} from '@proxy/utils/harness';
import {mcpToolSchema, type McpTool} from '@proxy/integrations';

import {checkedRequest} from '../../utils/checked-request';
import type {McpEndpoint} from './mcp-oauth';

/**
 * An MCP server, called one tool at a time over Streamable HTTP, every request through
 * `checkedRequest`, since a custom server is wherever its address says. Granola's, Notion's and
 * Linear's servers keep no session, so each call is a single JSON-RPC `tools/call` with the access
 * token, answered as JSON or as a one-event stream. A server that may keep one, as any custom
 * server may (`handshake`), is initialized first, as the spec asks, the call sent with the session
 * it answers with, and the session ended after.
 */

const TIMEOUT_MS = 30_000;

// The newest version this client speaks; a server may answer with an older one, which is then used.
const PROTOCOL_VERSION = '2025-06-18';

// How many pages of tools a server is asked for.
const MAX_TOOL_PAGES = 20;

const CLIENT_INFO = {name: 'personal-agent-proxy', title: 'Personal Agent Proxy', version: '1.0.0'};

/** What a tool answered, as JSON of the shape expected; anything else is the server not answering as it should. */
export function parseToolJson<T>(text: string, schema: z.ZodType<T>): Result<T, ApiError> {
	return Result.wrap((): unknown => JSON.parse(text))
		.mapErr((cause) => ApiErr.providerUnreachable(cause))
		.andThen((json) => parseSchema(schema, json).mapErr((error) => ApiErr.providerUnreachable(error)));
}

const jsonRpcErrorSchema = z.object({message: z.string()});

// A field beside a part's text that a server writes against the spec is left out, rather than failing the answer.
const lenient = <T>(schema: z.ZodType<T>) => schema.optional().catch(undefined);

const toolResponseSchema = z.object({
	result: z
		.object({
			content: z.array(
				z.object({
					type: z.string(),
					text: z.string().optional(),
					data: lenient(z.string()),
					mimeType: lenient(z.string()),
					uri: lenient(z.string()),
					name: lenient(z.string()),
					resource: lenient(z.object({uri: z.string(), mimeType: z.string().optional(), text: z.string().optional(), blob: z.string().optional()})),
				}),
			),
			structuredContent: lenient(z.record(z.string(), jsonValueSchema)),
			isError: z.boolean().optional(),
		})
		.optional(),
	error: jsonRpcErrorSchema.optional(),
});

/** A file a tool answered with: an image, a sound, or a resource embedded with its bytes. */
export type McpFile = {bytes: Uint8Array; type: string | null; name: string | null};

/** What a tool answered: its text parts joined by lines, its JSON, its files, its resources embedded as text, and its links to resources. */
export type McpToolContent = {
	text: string;
	structuredContent: Record<string, JsonValue> | null;
	files: McpFile[];
	resources: Array<{uri: string; text: string}>;
	links: Array<{uri: string; name: string}>;
};

type Part = NonNullable<z.infer<typeof toolResponseSchema>['result']>['content'][number];

// Base64 read leniently, as Node reads it.
function fileOf(part: Part): McpFile[] {
	if (part.data !== undefined) {
		return [{bytes: Buffer.from(part.data, 'base64'), type: part.mimeType ?? null, name: null}];
	}
	const {resource} = part;
	if (resource?.blob === undefined) {
		return [];
	}
	const name = URL.canParse(resource.uri) ? new URL(resource.uri).pathname.split('/').at(-1) || null : null;
	return [{bytes: Buffer.from(resource.blob, 'base64'), type: resource.mimeType ?? null, name}];
}

function resourceOf(part: Part): McpToolContent['resources'] {
	const {resource} = part;
	return resource?.blob === undefined && resource?.text !== undefined ? [{uri: resource.uri, text: resource.text}] : [];
}

function linkOf(part: Part): McpToolContent['links'] {
	return part.type === 'resource_link' && part.uri !== undefined ? [{uri: part.uri, name: part.name ?? part.uri}] : [];
}

const initializeResponseSchema = z.object({
	result: z.object({protocolVersion: z.string().optional()}).optional(),
	error: jsonRpcErrorSchema.optional(),
});

// Tools the server lists that don't fit the spec, such as one without a name, are left out.
const toolsListResponseSchema = z.object({
	result: z.object({tools: z.array(z.unknown()), nextCursor: z.string().optional()}).optional(),
	error: jsonRpcErrorSchema.optional(),
});

// The session a server keeps between calls, when it keeps one, and the protocol version it chose.
type McpSession = {sessionId: string | null; protocolVersion: string};

const NO_SESSION: McpSession = {sessionId: null, protocolVersion: PROTOCOL_VERSION};

// The last `data:` line of an event stream, or the body as it is when it is plain JSON.
function jsonRpcBody(body: string): string {
	const events = body
		.split('\n')
		.filter((line) => line.startsWith('data:'))
		.map((line) => line.slice('data:'.length).trim());
	return events.at(-1) ?? body;
}

type Posted = {json: unknown; sessionId: string | null};

// The longest `Retry-After` a 429 is waited out for, once, before the call fails as rate limited.
const RETRY_WITHIN_MS = 5_000;

// A request sent again once after a 429 with a short `Retry-After`: the server didn't handle it.
async function retriedOnce(send: () => Promise<Result<Response, FetchError>>): Promise<Result<Response, FetchError>> {
	const response = await send();
	if (response.isOk() || response.error.kind !== 'http' || response.error.status !== 429) {
		return response;
	}
	const wait = response.error.retryAfterMs;
	if (wait === undefined || wait > RETRY_WITHIN_MS) {
		return response;
	}
	await Bun.sleep(wait);
	return send();
}

// What a server needs beyond what the sign-in granted, as the spec has it say on a 403:
// `Bearer error="insufficient_scope", scope="…", error_description="This operation needs the dns.write scope"`.
const INSUFFICIENT_SCOPE = /error="insufficient_scope"/;
const SCOPE_DESCRIPTION = /error_description="([^"]*)"/;

// A 403: the sign-in, key or token lacks a permission the call needs, for the model to tell the
// person, who can sign in again granting it or give a key or token that has it; anything else,
// the credential turned down.
function forbidden(server: McpEndpoint, challenge: string | null): ApiError {
	if (!challenge || !INSUFFICIENT_SCOPE.test(challenge)) {
		return ApiErr.credentialsRejected();
	}
	const needs = SCOPE_DESCRIPTION.exec(challenge)?.[1] ?? 'This needs a permission the connection wasn’t given';
	return ApiErr.validationError(
		`${server.name} turned it down: ${needs}. The person who connected ${server.name} can give the connection that permission: by signing in to it again, granting it, or with a key or token that has it.`,
	);
}

// The Authorization header for a token: a bare one as a bearer token, as the spec asks; one typed
// in with its scheme in front, "Basic …", as written, for a server that takes another scheme.
function authorization(token: string): string {
	if (/\s/.test(token)) {
		return token;
	}
	return `Bearer ${token}`;
}

// One JSON-RPC message to the server, its answer parsed, or nothing for a notification. A token the
// server turns down is `credentials_rejected`, so the caller can refresh it.
function post(server: McpEndpoint, accessToken: string | null, session: McpSession | null, message: Record<string, unknown>): Promise<Result<Posted, ApiError>> {
	return Do(async ($) => {
		const headers: Record<string, string> = {'content-type': 'application/json', accept: 'application/json, text/event-stream'};
		if (accessToken !== null) {
			headers.authorization = authorization(accessToken);
		}
		if (session) {
			headers['mcp-protocol-version'] = session.protocolVersion;
		}
		if (session?.sessionId) {
			headers['mcp-session-id'] = session.sessionId;
		}
		const response = await retriedOnce(() =>
			checkedRequest(
				server.url,
				{method: 'POST', headers, body: JSON.stringify({jsonrpc: '2.0', ...message})},
				{parse: 'response', timeoutMs: TIMEOUT_MS, allowStatus: (status) => (status >= 200 && status < 300) || status === 403},
			),
		);
		if (response.isErr() && response.error.kind === 'http' && response.error.status === 401) {
			return $(Err(ApiErr.credentialsRejected()));
		}

		const answer = $(response.mapErr((error) => ApiErr.providerFailed(server.name, error)));
		if (answer.status === 403) {
			// Its body is never read, so it is let go, for the connection to be used again.
			await Result.wrapAsync(async () => answer.body?.cancel());
			return $(Err(forbidden(server, answer.headers.get('www-authenticate'))));
		}
		const body = $((await Result.wrapAsync(() => answer.text())).mapErr((cause) => ApiErr.providerUnreachable(cause)));
		const sessionId = answer.headers.get('mcp-session-id');
		if (body.trim() === '') {
			return {json: null, sessionId};
		}
		const json = $(Result.wrap((): unknown => JSON.parse(jsonRpcBody(body))).mapErr((cause) => ApiErr.providerFailed(server.name, {kind: 'parse', url: server.url, cause})));
		return {json, sessionId};
	});
}

// A request's answer, read with `schema`: a JSON-RPC error, or no result, is the server out of reach,
// in the error's own words where it has some, such as a param the tool doesn't take.
function readResult<T extends {result?: unknown; error?: {message: string}}>(server: McpEndpoint, what: string, schema: z.ZodType<T>, json: unknown): Result<NonNullable<T['result']>, ApiError> {
	return Do<NonNullable<T['result']>, ApiError>(($) => {
		const parsed = schema.safeParse(json);
		if (!parsed.success) {
			return $(Err(ApiErr.providerFailed(server.name, {kind: 'schema', url: server.url, issues: parsed.error.issues})));
		}
		const message = parsed.data;
		if (message.error || message.result === undefined || message.result === null) {
			const said = message.error?.message.trim();
			return $(Err(ApiErr.providerUnreachable(new Error(`${server.name}'s ${what} failed: ${said || 'no result'}`), said ? `${server.name} answered with an error: ${said}` : undefined)));
		}
		return message.result as NonNullable<T['result']>;
	});
}

// Initializes a session, as the spec asks before anything else, and tells the server it is ready;
// only for a server that may keep one. The rest are called as they are.
function openSession(server: McpEndpoint, accessToken: string | null): Promise<Result<McpSession, ApiError>> {
	return Do(async ($) => {
		if (!server.handshake) {
			return NO_SESSION;
		}
		const initialized = $(await post(server, accessToken, null, {id: 1, method: 'initialize', params: {protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO}}));
		const result = $(readResult(server, 'initialize', initializeResponseSchema, initialized.json));
		const session: McpSession = {sessionId: initialized.sessionId, protocolVersion: result.protocolVersion ?? PROTOCOL_VERSION};
		// A server that turns the notification down still answers requests, so its answer is not read.
		await post(server, accessToken, session, {method: 'notifications/initialized'});
		return session;
	});
}

// Ends a session the server keeps; one that doesn't let sessions be ended answers 405, which is fine.
async function closeSession(server: McpEndpoint, accessToken: string | null, session: McpSession): Promise<void> {
	if (!session.sessionId) {
		return;
	}
	const headers: Record<string, string> = {'mcp-session-id': session.sessionId, 'mcp-protocol-version': session.protocolVersion};
	if (accessToken !== null) {
		headers.authorization = authorization(accessToken);
	}
	await checkedRequest(server.url, {method: 'DELETE', headers}, {timeoutMs: TIMEOUT_MS});
}

// Runs `use` in a session of the server's, opened and closed around it where the server keeps one.
function inSession<T>(server: McpEndpoint, accessToken: string | null, use: (session: McpSession) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const session = $(await openSession(server, accessToken));
		const result = await use(session);
		await closeSession(server, accessToken, session);
		return $(result);
	});
}

/**
 * Calls one of a server's tools, all it answered. A token the server turns down is
 * `credentials_rejected`, so the caller can refresh it; a tool failing is what the server's
 * `toolError` makes of it, else the server out of reach, in the words the tool wrote for the model,
 * so an agent can tell a failure worth trying again from one that isn't. No token is sent for a
 * server that takes none (`null`).
 */
export function callMcpToolContent(server: McpEndpoint, accessToken: string | null, name: string, args: Record<string, unknown>): Promise<Result<McpToolContent, ApiError>> {
	return inSession(server, accessToken, (session) =>
		Do(async ($) => {
			const posted = $(await post(server, accessToken, server.handshake ? session : null, {id: 1, method: 'tools/call', params: {name, arguments: args}}));
			const result = $(readResult(server, name, toolResponseSchema, posted.json));
			const text = result.content.map((block) => block.text ?? '').join('\n');
			if (result.isError) {
				const said = text.trim();
				return $(
					Err(server.toolError?.(text) ?? ApiErr.providerUnreachable(new Error(`${server.name}'s ${name} failed: ${text}`), said ? `${server.name} answered with an error: ${said}` : undefined)),
				);
			}
			return {text, structuredContent: result.structuredContent ?? null, files: result.content.flatMap(fileOf), resources: result.content.flatMap(resourceOf), links: result.content.flatMap(linkOf)};
		}),
	);
}

/** Calls one of a server's tools, as `callMcpToolContent` does, its answer's text. */
export async function callMcpTool(server: McpEndpoint, accessToken: string | null, name: string, args: Record<string, unknown>): Promise<Result<string, ApiError>> {
	return (await callMcpToolContent(server, accessToken, name, args)).map((content) => content.text);
}

/** The tools a server lists, every page of them, as the server describes them. */
export function listMcpTools(server: McpEndpoint, accessToken: string | null): Promise<Result<McpTool[], ApiError>> {
	return inSession(server, accessToken, (session) =>
		Do(async ($) => {
			const tools: McpTool[] = [];
			let cursor: string | undefined;
			for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
				const posted = $(await post(server, accessToken, session, {id: page + 1, method: 'tools/list', params: cursor === undefined ? {} : {cursor}}));
				const result = $(readResult(server, 'tools/list', toolsListResponseSchema, posted.json));
				tools.push(...result.tools.flatMap((tool) => mcpToolSchema.safeParse(tool).data ?? []));
				cursor = result.nextCursor;
				if (cursor === undefined || cursor === '') {
					return tools;
				}
			}
			return tools;
		}),
	);
}

import {Err, Ok, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do} from '@proxy/utils';

import {callMcpTool, parseToolJson} from '../mcp/mcp-client';
import type {ProviderAccount} from '../mcp/built-in';
import type {McpServer} from '../mcp/mcp-oauth';
import {cloudflareToolError} from './errors';
import {CLOUDFLARE_SCOPES} from './scopes';

/**
 * Cloudflare's MCP server, which reaches all of Cloudflare's API with two tools that run code:
 * `execute` runs a JavaScript function calling `cloudflare.request()` with the connection's token,
 * and `search` one reading Cloudflare's OpenAPI document (`spec`). Agents never write that code:
 * each request is one Personal Agent Proxy writes from the request's method, path and body, so a
 * request does only what its method says. Both answer with what the function returned, as JSON;
 * `docs` searches developers.cloudflare.com. The server would cut an answer to about 6,000 tokens,
 * a list's last items turned into a "--- TRUNCATED --- 13 more items" item, which reads as the
 * whole list, so it is asked not to (`truncateToolResult=false`), and Personal Agent Proxy turns
 * down an answer too long to pass on instead (`MAX_RESPONSE_CHARACTERS`). A tool that fails says
 * why in words: "Error: Cloudflare API error: GET /zones returned HTTP 403: …".
 */

const BASE = 'https://mcp.cloudflare.com';

export const CLOUDFLARE: McpServer = {
	name: 'Cloudflare',
	url: `${BASE}/mcp?truncateToolResult=false`,
	// A token for the endpoint is good for its address with a query of the server's own.
	resource: `${BASE}/mcp`,
	registerUrl: `${BASE}/register`,
	authorizeUrl: `${BASE}/authorize`,
	tokenUrl: `${BASE}/token`,
	// What a sign-in asks for, which the person can narrow on Cloudflare's page (`scopes.ts`).
	scope: CLOUDFLARE_SCOPES.join(' '),
	// Everything a request fails with, Cloudflare's errors and what permission it needed, is for the
	// model to act on; a token Cloudflare turns down fails at the door instead.
	toolError: cloudflareToolError,
};

// Who a credential is: a user, by their email, for a sign-in or a user's token; an account, by its
// name, for an account's token. The id never changes, as a name or an email may.
const whoamiSchema = z.object({id: z.string(), email: z.string().optional(), name: z.string().optional()});

/**
 * The Cloudflare account a sign-in or token is for, as the connection shows it: the email of who
 * signed in, or whose token it is, or the account an account's token is for, by name; and
 * Cloudflare's id for it, by which a connection is told to be the same. Signing in again as the
 * same person, or giving a token of the same account, renews its connection, even after the name
 * changed, and two accounts of the same name are two connections.
 */
export function getCloudflareAccount(token: string): Promise<Result<ProviderAccount, ApiError>> {
	return Do(async ($) => {
		const who = $(parseToolJson($(await callMcpTool(CLOUDFLARE, token, 'whoami', {})), whoamiSchema));
		return {account: who.email?.toLowerCase() ?? who.name ?? who.id, accountId: who.id};
	});
}

/** JSON, as a request's body is. */
export type Json = z.infer<ReturnType<typeof z.json>>;

/** A request to Cloudflare's API, as `cloudflare.request()` takes it. */
export type CloudflareRequest = {method: string; path: string; body?: Json};

/**
 * The function `execute` runs for one request: it sends the request as it is, `{account_id}` in
 * its path the account the call is for, and returns Cloudflare's answer. `accountId` throws where
 * none was named and there are several, so it is read only for a path with `{account_id}`.
 * Everything the request says is written in as JSON, so nothing of it runs as code.
 */
export function requestCode(request: CloudflareRequest): string {
	return [
		'async () => {',
		`\tconst request = ${JSON.stringify(request)};`,
		"\tconst path = request.path.includes('{account_id}') ? request.path.replaceAll('{account_id}', accountId) : request.path;",
		'\treturn cloudflare.request({...request, path});',
		'}',
	].join('\n');
}

// Cloudflare's OpenAPI document, as far as a search reads it, its references already filled in.
type ApiOperation = {
	summary?: string;
	description?: string;
	// The products it is part of: "DNS Records for a Zone".
	tags?: string[];
	parameters?: Json;
	requestBody?: {content?: Record<string, {schema?: Json}>};
};

type ApiMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export type ApiSpec = {paths: Record<string, Partial<Record<ApiMethod, ApiOperation>>>};

/** One endpoint, as a search for it answers. */
export type EndpointDetails = {endpoint: string; summary?: string; description?: string; parameters?: Json; body?: Json};

/**
 * A search of the API reference, run in Cloudflare's sandbox, where `spec` is the document: one
 * endpoint, "POST /zones/{zone_id}/dns_records", answers with its summary, parameters and JSON
 * body; words, "dns records", with every endpoint whose method, path, summary or product has each
 * of them, one a line, "GET /zones/{zone_id}/dns_records List DNS Records", the first `max`. It is
 * sent as its source, so it uses nothing from around it.
 */
export function findEndpoints(search: string, spec: ApiSpec, max: number): string | EndpointDetails {
	const methods: ApiMethod[] = ['get', 'post', 'put', 'patch', 'delete'];
	const one = /^(\w+)\s+(\/\S*)$/.exec(search);
	const method = methods.find((candidate) => candidate === one?.[1]?.toLowerCase());
	const operation = one?.[2] && method ? spec.paths[one[2]]?.[method] : undefined;
	if (one?.[2] && method && operation) {
		const content = operation.requestBody?.content;
		return {
			endpoint: `${method.toUpperCase()} ${one[2]}`,
			summary: operation.summary,
			description: operation.description,
			parameters: operation.parameters,
			body: content?.['application/json']?.schema ?? (content ? Object.keys(content).join(', ') : undefined),
		};
	}

	const words = search.toLowerCase().split(/\s+/).filter(Boolean);
	const found: string[] = [];
	for (const [path, item] of Object.entries(spec.paths)) {
		for (const candidate of methods) {
			const endpoint = item[candidate];
			const text = endpoint ? [candidate, path, endpoint.summary ?? '', ...(endpoint.tags ?? [])].join(' ').toLowerCase() : '';
			if (endpoint && words.every((word) => text.includes(word))) {
				found.push(`${candidate.toUpperCase()} ${path} ${endpoint.summary ?? ''}`.trim());
			}
		}
	}
	if (found.length === 0) {
		return 'No endpoint has every one of those words: try fewer, or other words for the product.';
	}
	const more = found.length > max ? [`and ${found.length - max} more: add words to narrow it`] : [];
	return [...found.slice(0, max), ...more].join('\n');
}

// How many endpoints a search lists before asking for a narrower one.
const MAX_ENDPOINTS = 50;

/** The function `search` runs for a search of the API reference: `findEndpoints`, the search written in as JSON. */
export function endpointsCode(search: string): string {
	return `async () => (${findEndpoints.toString()})(${JSON.stringify(search)}, spec, ${MAX_ENDPOINTS})`;
}

// GraphQL analytics queries are sent to `/graphql`, as a POST, and only read.
const GRAPHQL_PATH = /^\/graphql\/?(\?|$)/;

/** Whether a path is Cloudflare's GraphQL analytics API. */
export function isGraphqlPath(path: string): boolean {
	return GRAPHQL_PATH.test(path);
}

const API_ORIGIN = /^https:\/\/api\.cloudflare\.com\/client\/v4(?=\/)/;

/** A path as the API reference writes it, from one with or without the API's own address before it. */
export function requestPath(raw: string): Result<string, ApiError> {
	const path = raw.trim().replace(API_ORIGIN, '');
	if (!path.startsWith('/') || /\s/.test(path)) {
		return Err(ApiErr.validationError('Give the path as Cloudflare’s API reference writes it, such as /zones or /accounts/{account_id}/workers/scripts'));
	}
	return Ok(path);
}

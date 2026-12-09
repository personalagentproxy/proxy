import {Err, Ok, Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do} from '@proxy/utils';

import {callMcpTool, parseToolJson} from '../mcp/mcp-client';
import type {McpServer} from '../mcp/mcp-oauth';

/**
 * Notion's MCP server and what its tools answer, as the person's own pages read them: JSON, a
 * page's own text inside it as Notion writes it for models, `<properties>` as JSON and `<content>`
 * as Notion-flavored Markdown. A sign-in is for one workspace, as the person who
 * signed in, and lasts at most 180 days, however often its tokens are refreshed; after that the
 * connection has to be signed in again.
 */

const BASE = 'https://mcp.notion.com';

// What a failed tool says: `{"code": "object_not_found", "message": "Could not find page…"}`.
const toolFailureSchema = z.object({code: z.string(), message: z.string().optional()});

function notionToolError(text: string): ApiError | null {
	const failure = parseToolJson(text, toolFailureSchema);
	if (failure.isErr()) {
		return null;
	}
	if (failure.value.code === 'object_not_found') {
		return ApiErr.notFound('page');
	}
	if (failure.value.code === 'validation_error') {
		return ApiErr.validationError(`Notion turned it down: ${failure.value.message ?? 'not valid'}`);
	}
	return null;
}

export const NOTION: McpServer = {
	name: 'Notion',
	url: `${BASE}/mcp`,
	registerUrl: `${BASE}/register`,
	authorizeUrl: `${BASE}/authorize`,
	tokenUrl: `${BASE}/token`,
	scope: 'default',
	toolError: notionToolError,
};

// The workspace is named where Notion says it; a sign-in it says nothing of the workspace for is named by who signed in alone.
const selfSchema = z.object({workspace: z.object({name: z.string().optional()}).optional(), user: z.object({name: z.string().optional(), email: z.string().optional()})});

/**
 * The Notion account a sign-in is for, by who signed in and the workspace they chose, as
 * `notion-get-self` names them: "alex@example.com · Acme". Signing in to another workspace is
 * another connection.
 */
export function getNotionAccount(accessToken: string): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const text = $(await callMcpTool(NOTION, accessToken, 'notion-get-self', {}));
		const {workspace, user} = $(parseToolJson(text, selfSchema));
		const who = user.email?.toLowerCase() ?? user.name;
		if (!who) {
			return $(Err(ApiErr.providerUnreachable(new Error('Notion did not say who signed in'))));
		}
		return workspace?.name ? `${who} · ${workspace.name}` : who;
	});
}

// Notion's ids, 32 hex digits, written with or without dashes.
const HEX_ID = /^[0-9a-f]{32}$/;

/** A page's or database's id, 32 hex digits without dashes; null for anything else. */
export function notionId(id: string): string | null {
	const plain = id.replace(/-/g, '').toLowerCase();
	return HEX_ID.test(plain) ? plain : null;
}

// Notion wraps some addresses in braces for models to copy: `{{collection://…}}`.
function unwrap(url: string): string {
	return url.replace(/^\{\{/, '').replace(/\}\}$/, '');
}

// The id at the end of a page's or database's address: `https://app.notion.com/p/3e4955a63d7e8069a438e7961ef050ef?pvs=204`.
function idOfUrl(url: string): string | null {
	const plain = unwrap(url);
	const match = /([0-9a-f]{32})$/i.exec(URL.canParse(plain) ? new URL(plain).pathname : '');
	return match?.[1] ? match[1].toLowerCase() : null;
}

// A page's address without what Notion adds for its own tracking.
function plainUrl(url: string): string {
	const plain = unwrap(url);
	if (!URL.canParse(plain)) {
		return plain;
	}
	const parsed = new URL(plain);
	parsed.search = '';
	return parsed.toString();
}

export type NotionKind = 'Page' | 'Database';

/** A page or database as a list shows it, its record id as Personal Agent Proxy writes it. */
export type NotionNode = {
	id: string;
	kind: NotionKind;
	title: string;
	url: string;
	// Where it is, "Outreach / Companies"; empty at the top of the workspace or when Notion doesn't say.
	path: string;
	// The day it was last edited, `2026-09-24`, where Notion says.
	day: string | null;
};

// Pages and databases alike, and, from search, what it finds in other tools connected to Notion.
const listedSchema = z.object({
	type: z.string(),
	id: z.string().optional(),
	url: z.string().optional(),
	title: z.string().optional(),
	path: z.string().optional(),
	// "13 days ago (2026-09-24)".
	timestamp: z.string().optional(),
});

const recentSchema = z.object({results: z.array(listedSchema), nextCursor: z.string().nullish()});
const searchSchema = z.object({results: z.array(listedSchema)});

function listedNodes(results: Array<z.infer<typeof listedSchema>>): NotionNode[] {
	return results.flatMap((result) => {
		const id = (result.id && notionId(result.id)) || (result.url && idOfUrl(result.url));
		if ((result.type !== 'page' && result.type !== 'database') || !id) {
			return [];
		}
		return [
			{
				id,
				kind: result.type === 'page' ? 'Page' : 'Database',
				title: result.title || 'Untitled',
				url: result.url ? plainUrl(result.url) : '',
				path: result.path ?? '',
				day: /\((\d{4}-\d{2}-\d{2})\)/.exec(result.timestamp ?? '')?.[1] ?? null,
			},
		];
	});
}

/** The pages and databases in a `notion-list-recent-pages` answer, as Notion orders them, and its next page's cursor. */
export function parseNotionRecent(text: string): Result<{nodes: NotionNode[]; nextCursor: string | null}, ApiError> {
	return parseToolJson(text, recentSchema).map((answer) => ({nodes: listedNodes(answer.results), nextCursor: answer.nextCursor ?? null}));
}

/** The pages and databases in a `notion-search` answer, best match first; other tools' results left out. */
export function parseNotionSearch(text: string): Result<NotionNode[], ApiError> {
	return parseToolJson(text, searchSchema).map((answer) => listedNodes(answer.results));
}

const propertyValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]);
const propertiesSchema = z.record(z.string(), propertyValueSchema);

/** A page's properties as Notion gives them: text, numbers, lists of pages or people. */
export type NotionProperties = z.infer<typeof propertiesSchema>;

// What a property holds, written out; Notion leaves rollups and formulas as references it doesn't resolve.
export function propertyText(value: NotionProperties[string] | undefined): string {
	if (value === null || value === undefined) {
		return '';
	}
	const text = Array.isArray(value) ? value.join(', ') : String(value);
	return /^(rollupResult|formulaResult):\/\//.test(text) ? '' : text;
}

/** A database row's properties written out, one "Name: value" a line, empty ones left out. */
export function propertyLines(properties: NotionProperties): string {
	return Object.entries(properties)
		.map(([name, value]) => [name, propertyText(value)] as const)
		.filter(([, text]) => text !== '')
		.map(([name, text]) => `${name}: ${text}`)
		.join('\n');
}

/** A page, a database row's properties beside its content. */
export type NotionPage = {
	id: string;
	title: string;
	url: string;
	path: string;
	// When it was last edited, as an ISO time; empty when Notion doesn't say.
	edited: string;
	// The properties as Notion gave them, the title and the page's address left out.
	properties: NotionProperties;
	content: string;
};

const fetchedSchema = z.object({
	metadata: z.object({type: z.string()}),
	title: z.string().optional(),
	url: z.string().optional(),
	path: z.string().optional(),
	icon: z.object({type: z.string(), emoji: z.string().optional()}).nullish(),
	page_last_edited_at: z.string().optional(),
	text: z.string(),
});

// What is between an element's tags in a fetched page, as Notion wrote it; null when it isn't there.
// The content runs to its last closing tag, since what is written in it can hold one too.
function between(text: string, tag: 'properties' | 'content'): string | null {
	const open = `<${tag}>\n`;
	const close = `\n</${tag}>`;
	const start = text.indexOf(open);
	const end = tag === 'content' ? text.lastIndexOf(close) : text.indexOf(close, start);
	if (start === -1 || end < start + open.length) {
		return null;
	}
	return text.slice(start + open.length, end);
}

/** The page a `notion-fetch` answer describes, its title without the emoji Notion puts first; anything but a page is not found. */
export function parseNotionPage(text: string): Result<NotionPage, ApiError> {
	return parseToolJson(text, fetchedSchema).andThen((fetched) => {
		const id = fetched.url ? idOfUrl(fetched.url) : null;
		if (fetched.metadata.type !== 'page' || !id) {
			return Err(ApiErr.notFound('page'));
		}
		const json = between(fetched.text, 'properties');
		const parsed: Result<NotionProperties, ApiError> = json === null ? Ok({}) : parseToolJson(json, propertiesSchema);
		return parsed.map((all) => {
			const emoji = fetched.icon?.emoji;
			const title = (emoji && fetched.title?.startsWith(`${emoji} `) ? fetched.title.slice(emoji.length + 1) : fetched.title) || 'Untitled';
			// A database row's title is in a property of the database's own name, the one holding it.
			const titleProperty = Object.keys(all).find((name) => name !== 'title' && name !== 'url' && all[name] === title) ?? 'title';
			return {
				id,
				title,
				url: plainUrl(fetched.url ?? ''),
				path: fetched.path ?? '',
				edited: fetched.page_last_edited_at ?? '',
				properties: Object.fromEntries(Object.entries(all).filter(([name]) => name !== 'title' && name !== 'url' && name !== titleProperty)),
				content: between(fetched.text, 'content') ?? '',
			};
		});
	});
}

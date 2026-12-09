import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do} from '@proxy/utils';

import {callMcpToolFor} from '../connections/mcp/mcp-session';
import {NOTION, notionId, parseNotionPage, parseNotionRecent, parseNotionSearch, propertyLines, type NotionNode} from '../connections/notion/notion-mcp';
import {requireFirstPage, type DataRecord, type ListQuery, type RecordPage, type RecordStore, type RecordTarget} from './connector';

/**
 * A Notion workspace's pages as the person's own pages find and read them, as the Ask widget does,
 * fetched live from Notion's MCP server as the person who signed in: their Recents, the pages and
 * databases they opened lately, 50 to a page, or the 50 best matches of Notion's search, and a page
 * opened by its id, a database row's properties written out beside its content. Agents use
 * Notion's own tools instead (the catalog's `NOTION_TOOLS`).
 */

const PAGE_SIZE = 50;

function callNotion(target: RecordTarget, name: string, args: Record<string, unknown>): Promise<Result<string, ApiError>> {
	return callMcpToolFor(NOTION, target.connection, name, args);
}

// Where Notion gave an address.
function urlOf(url: string): Pick<DataRecord, 'url'> {
	return url ? {url} : {};
}

function nodeRecord(node: NotionNode): DataRecord {
	return {id: node.id, values: {title: node.title, kind: node.kind, path: node.path}, updatedAt: node.day ?? '', ...urlOf(node.url)};
}

function list(target: RecordTarget, query: ListQuery): Promise<Result<RecordPage, ApiError>> {
	return Do(async ($) => {
		if (query.search !== null) {
			$(requireFirstPage(query));
			const text = $(await callNotion(target, 'notion-search', {query: query.search, page_size: PAGE_SIZE, max_highlight_length: 0}));
			return {records: $(parseNotionSearch(text)).map(nodeRecord), nextPage: null};
		}
		const text = $(await callNotion(target, 'notion-list-recent-pages', {limit: PAGE_SIZE, ...(query.page ? {cursor: query.page} : {})}));
		const recent = $(parseNotionRecent(text));
		return {records: recent.nodes.map(nodeRecord), nextPage: recent.nextCursor};
	});
}

// Only ever a page's id goes to Notion's fetch, which also takes addresses, `memory` and Notion's
// own documents; anything else, and anything but a page, is not found.
function get(target: RecordTarget, recordId: string): Promise<Result<DataRecord, ApiError>> {
	return Do(async ($) => {
		const id = notionId(recordId);
		if (!id) {
			return $(Err(ApiErr.notFound('record', recordId)));
		}
		const text = $((await callNotion(target, 'notion-fetch', {id})).mapErr((error) => (error.kind === 'not_found' ? ApiErr.notFound('record', recordId) : error)));
		const page = $(parseNotionPage(text).mapErr(() => ApiErr.notFound('record', recordId)));
		return {
			id: page.id,
			values: {title: page.title, kind: 'Page', path: page.path, edited: page.edited, properties: propertyLines(page.properties), content: page.content},
			updatedAt: page.edited,
			...urlOf(page.url),
		};
	});
}

export const notionConnector = {list, get} satisfies RecordStore;

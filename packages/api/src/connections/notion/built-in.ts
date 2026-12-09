import {named, textParam, type BuiltInMcp, type ToolGuard} from '../mcp/built-in';
import {getNotionAccount, NOTION} from './notion-mcp';

// Trashing the whole database, or dropping a column with what every row holds in it, through the
// tool that edits a database's columns.
const dataSourceGuard: ToolGuard = (params) => (params.in_trash === true || (typeof params.statements === 'string' && /\bDROP\s+COLUMN\b/i.test(params.statements)) ? ['delete'] : []);

// Replacing a page's content where that deletes the pages and databases in it.
const pageGuard: ToolGuard = (params) => (params.allow_deleting_content === true ? ['delete'] : []);

/**
 * Notion, through its MCP server, as Granola is, whose tools agents get as the server lists them
 * (the catalog's `NOTION_TOOLS`). A new Notion connection lets agents read by default; the rest
 * are turned on on the connection's page. `tools` is what a custom connection to Notion's server
 * became when it was built in.
 */
export const NOTION_MCP: BuiltInMcp = {
	integrationId: 'notion',
	server: NOTION,
	account: named(getNotionAccount),
	defaults: ['read'],
	guards: {'notion-update-data-source': dataSourceGuard, 'notion-update-page': pageGuard},
	tools: {
		'notion-search': {actions: ['read'], run: (params) => ({collectionId: 'pages', operation: 'list', query: textParam(params, 'query')})},
		'notion-fetch': {actions: ['read'], run: () => ({collectionId: 'pages', operation: 'view'})},
		'notion-create-pages': {actions: ['create'], run: () => ({collectionId: 'pages', operation: 'create'})},
		'notion-update-page': {actions: ['edit'], run: () => ({collectionId: 'pages', operation: 'update'})},
	},
};

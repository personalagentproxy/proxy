import {named, type BuiltInMcp} from '../mcp/built-in';
import {listMcpTools} from '../mcp/mcp-client';
import {getLinearAccount, LINEAR} from './linear-mcp';

/**
 * Linear, through its MCP server, as Granola and Notion are, signed in to or given one of its API
 * keys, which its server takes as a bearer token too, whose tools agents get as the server lists
 * them (the catalog's `LINEAR_TOOLS`). A new Linear connection lets agents read by default; the
 * rest are turned on on the connection's page. `tools` is what a custom connection to Linear's
 * server became when it was built in; its runs stay tool runs, as agents' runs of Linear's tools
 * are.
 */
export const LINEAR_MCP: BuiltInMcp = {
	integrationId: 'linear',
	server: LINEAR,
	account: named(getLinearAccount),
	// Linear turns a bad key down at the door, so listing the tools with it is enough.
	apiKey: {check: async (key) => (await listMcpTools(LINEAR, key)).map(() => undefined)},
	defaults: ['read'],
	tools: {
		list_issues: {actions: ['read']},
		get_issue: {actions: ['read']},
		save_issue: {actions: ['create', 'edit']},
	},
};

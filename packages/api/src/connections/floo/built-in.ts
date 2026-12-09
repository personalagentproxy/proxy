import {type BuiltInMcp} from '../mcp/built-in';
import {listMcpTools} from '../mcp/mcp-client';
import {FLOO} from './floo-mcp';

/**
 * Floo, through its MCP server, as Exa and Parallel are, signed in to or given a Floo API key,
 * which its server takes as a bearer token too. Floo says nothing of who signed in, so the
 * person names each connection, and an organization can have as many as it likes. A new Floo
 * connection lets agents read an account's organizations, apps, deploys and logs by default;
 * creating and changing apps is turned on on the connection's page.
 */
export const FLOO_MCP: BuiltInMcp = {
	integrationId: 'floo',
	server: FLOO,
	// Floo turns a bad key down at the door, so listing the tools with it is enough.
	apiKey: {check: (key) => listMcpTools(FLOO, key).map(() => undefined)},
	defaults: ['read'],
	tools: {
		list_orgs: {actions: ['read'], run: () => ({collectionId: 'apps', operation: 'list'})},
		list_apps: {actions: ['read'], run: () => ({collectionId: 'apps', operation: 'list'})},
		list_deploys: {actions: ['read'], run: () => ({collectionId: 'apps', operation: 'list'})},
		get_logs: {actions: ['read'], run: () => ({collectionId: 'apps', operation: 'logs'})},
		create_app: {actions: ['manage'], run: () => ({collectionId: 'apps', operation: 'make'})},
		plan_deploy: {actions: ['manage'], run: () => ({collectionId: 'apps', operation: 'deploy'})},
		set_env_var: {actions: ['manage'], run: () => ({collectionId: 'apps', operation: 'configure'})},
	},
};

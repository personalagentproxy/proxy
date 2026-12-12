import {ApiErr, type ApiError} from '@proxy/utils';

import type {McpServer} from '../mcp/mcp-oauth';

/**
 * Floo's MCP server and what its tools answer. Floo runs production web apps for agents:
 * hosting, Postgres, sign-in for people and agents, scheduled jobs, file storage, secrets and
 * logs, managed through its tools (`list_orgs`, `list_apps`, `create_app`, `plan_deploy`,
 * `list_deploys`, `get_logs`, `set_env_var`, and more). Its authorization server is its own API
 * host, found from the server's OAuth metadata at
 * `https://api.getfloo.com/.well-known/oauth-authorization-server`, which names the one scope
 * it supports, `admin`. The same server also takes a Floo API key as its bearer token.
 */

const AUTH_BASE = 'https://api.getfloo.com';

export const FLOO: McpServer = {
	name: 'Floo',
	url: 'https://api.getfloo.com/mcp',
	registerUrl: `${AUTH_BASE}/oauth/register`,
	authorizeUrl: `${AUTH_BASE}/oauth/authorize`,
	tokenUrl: `${AUTH_BASE}/oauth/token`,
	scope: 'admin',
	toolError: flooToolError,
};

// A key Floo turns down fails the call, not the request, as its server answers a bad key with
// an "Invalid API key" detail; anything else is passed on in Floo's words.
function flooToolError(text: string): ApiError {
	if (/invalid api key/i.test(text)) {
		return ApiErr.credentialsRejected();
	}
	return ApiErr.validationError(`Floo turned it down: ${text.trim() || 'it didn’t say why'}`);
}

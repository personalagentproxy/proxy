import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import {findIntegration, passedServerTools, type McpTool, type PassedTools} from '@proxy/integrations';

import {callCustomTool, listCustomTools} from '../custom/custom-mcp';
import {apiIntegration} from '../integrations';
import type {BuiltInMcp} from './built-in';
import {listMcpTools} from './mcp-client';
import {callMcpToolFor, withMcpToken} from './mcp-session';

/**
 * The tools of a connection's MCP server, listed and called as they are: a custom server's, every
 * tool of its own; or, for an integration built on its provider's server that passes the server's
 * tools on to agents (`@proxy/integrations` PassedTools), those of them it names, without the
 * params it hides, which are left out of a call too. Their list is kept on the connection and
 * asked for again as a custom server's is (`custom/refresh-tools.ts`).
 */

type StoredConnection = {id: string; integrationId: string; credential: string | null};

const CUSTOM_MCP = 'mcp';

type Passing = {builtIn: BuiltInMcp; passed: PassedTools};

// The server and the tools an integration passes on; none for one that doesn't.
function passingOf(integrationId: string): Passing | null {
	const passed = findIntegration(integrationId)?.passedTools;
	const builtIn = apiIntegration(integrationId)?.builtInMcp;
	return passed && builtIn ? {builtIn, passed} : null;
}

/** Whether a connection's tools are its server's own, listed by the server: a custom server's, or one whose integration passes them on. */
export function listsServerTools(connection: {integrationId: string}): boolean {
	return connection.integrationId === CUSTOM_MCP || passingOf(connection.integrationId) !== null;
}

// No server to ask, for a connection whose tools aren't its server's own.
function noServer(connection: StoredConnection): ApiError {
	return ApiErr.internalError(new Error(`${connection.integrationId} doesn’t pass its server’s tools on`));
}

/** The connection's server's tools as it lists them now: a custom server's every one, else those its integration passes on. */
export function listServerTools(connection: StoredConnection): Promise<Result<McpTool[], ApiError>> {
	if (connection.integrationId === CUSTOM_MCP) {
		return listCustomTools(connection);
	}
	const passing = passingOf(connection.integrationId);
	if (!passing) {
		return Promise.resolve(Err(noServer(connection)));
	}
	const {server} = passing.builtIn;
	return withMcpToken(server, connection, async (accessToken) => (await listMcpTools(server, accessToken)).map((tools) => passedServerTools(passing.passed, tools)));
}

/** Calls one of the connection's server's tools, what it answered as text; a hidden param an agent sent anyway is left out. */
export function callServerTool(connection: StoredConnection, name: string, args: Record<string, unknown>): Promise<Result<string, ApiError>> {
	if (connection.integrationId === CUSTOM_MCP) {
		return callCustomTool(connection, name, args);
	}
	const passing = passingOf(connection.integrationId);
	if (!passing) {
		return Promise.resolve(Err(noServer(connection)));
	}
	const sent = Object.fromEntries(Object.entries(args).filter(([key]) => !passing.passed.hiddenParams.includes(key)));
	return callMcpToolFor(passing.builtIn.server, connection, name, sent);
}

/** The actions a run of one of the connection's server's tools needs beyond the tool's own, by its params (`BuiltInMcp.guards`). */
export function guardedActions(connection: {integrationId: string}, name: string, args: Record<string, unknown>): string[] {
	return passingOf(connection.integrationId)?.builtIn.guards?.[name]?.(args) ?? [];
}

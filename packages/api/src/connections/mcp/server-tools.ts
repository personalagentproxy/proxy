import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do} from '@proxy/utils';
import {findIntegration, passedServerTools, type McpTool, type PassedTools} from '@proxy/integrations';
import type {ServerToolResult} from '@proxy/contracts/agent-side';

import {type BlobOwner, storeBlob} from '../../blobs/blobs';
import {streamOf} from '../../native/files/content';
import {extensionOf} from '../../native/files/names';
import {callCustomTool, listCustomTools} from '../custom/custom-mcp';
import {apiIntegration} from '../integrations';
import type {BuiltInMcp} from './built-in';
import {callMcpToolContent, listMcpTools, type McpFile, type McpToolContent} from './mcp-client';
import {withMcpToken} from './mcp-session';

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

// All the connection's server's tool answered; a hidden param an agent sent anyway is left out.
function callTool(connection: StoredConnection, name: string, args: Record<string, unknown>): Promise<Result<McpToolContent, ApiError>> {
	if (connection.integrationId === CUSTOM_MCP) {
		return callCustomTool(connection, name, args);
	}
	const passing = passingOf(connection.integrationId);
	if (!passing) {
		return Promise.resolve(Err(noServer(connection)));
	}
	const {server} = passing.builtIn;
	const sent = Object.fromEntries(Object.entries(args).filter(([key]) => !passing.passed.hiddenParams.includes(key)));
	return withMcpToken(server, connection, (accessToken) => callMcpToolContent(server, accessToken, name, sent));
}

// A file's name where the server gave none, as for an image: the tool's, numbered after the first,
// with its type's extension, "get_screenshot.png", "get_screenshot 2.png".
function fileName(file: McpFile, tool: string, index: number): string {
	if (file.name !== null) {
		return file.name;
	}
	const extension = file.type === null ? null : extensionOf(file.type);
	return `${tool}${index === 0 ? '' : ` ${index + 1}`}${extension === null ? '' : `.${extension}`}`;
}

/**
 * Calls one of the connection's server's tools for the owner. Its files are made blobs of the
 * owner's, as `attachments_blob` and `files_blob` hand files over, so their bytes go through no
 * script, chat or log; what the tool gave none of is left out, so a tool that answers only text is
 * answered `{text}`.
 */
export function callServerTool(connection: StoredConnection, owner: BlobOwner, name: string, args: Record<string, unknown>): Promise<Result<ServerToolResult, ApiError>> {
	return Do(async ($) => {
		const content = $(await callTool(connection, name, args));
		const blobs: NonNullable<ServerToolResult['blobs']> = [];
		for (const [index, file] of content.files.entries()) {
			const blob = $(await storeBlob(owner, {name: fileName(file, name, index), type: file.type}, streamOf(file.bytes)));
			blobs.push({blob: blob.id, name: blob.name, type: blob.type, size: blob.size});
		}
		return {
			text: content.text,
			...(content.structuredContent === null ? {} : {structuredContent: content.structuredContent}),
			...(blobs.length === 0 ? {} : {blobs}),
			...(content.links.length === 0 ? {} : {links: content.links}),
		};
	});
}

/** The actions a run of one of the connection's server's tools needs beyond the tool's own, by its params (`BuiltInMcp.guards`). */
export function guardedActions(connection: {integrationId: string}, name: string, args: Record<string, unknown>): string[] {
	return passingOf(connection.integrationId)?.builtIn.guards?.[name]?.(args) ?? [];
}

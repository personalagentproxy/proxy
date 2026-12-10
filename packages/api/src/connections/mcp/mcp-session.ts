import {Err, type Result} from 'ts-results-es';
import type {z} from 'zod';

import {ApiErr, type ApiError} from '@proxy/utils';

import {callWithToken, type TokenRefresher} from '../token-session';
import {callMcpTool} from './mcp-client';
import {builtInCredentialSchema, type McpCredential, type OAuthCredential} from './mcp-credential';
import {isExpiring, refreshMcpTokens, type McpServer} from './mcp-oauth';

type StoredConnection = {id: string; credential: string | null};

// A credential the session sends is nothing, a token or key, or a sign-in's, with whatever else it
// holds beside them, as a custom server's address and endpoints, kept as it is when the tokens are
// replaced.
function isSignIn<C extends McpCredential>(credential: C): credential is C & OAuthCredential {
	return credential.auth === 'oauth';
}

// A token or key is sent as it is and never refreshed: one the server turns down twice has to be
// replaced. A sign-in is refreshed with the server `serverOf` finds for it.
function mcpRefresher<C extends McpCredential>(serverOf: (signIn: C & OAuthCredential) => McpServer, schema: z.ZodType<C>): TokenRefresher<C> {
	return {
		schema,
		isExpiring: (credential) => isSignIn(credential) && isExpiring(credential),
		canRefresh: (credential) => isSignIn(credential) && credential.refreshToken !== null,
		refresh: async (credential) => {
			if (!isSignIn(credential)) {
				return Err(ApiErr.credentialsRejected());
			}
			return (await refreshMcpTokens(serverOf(credential), credential)).map((tokens): C => ({...credential, ...tokens}));
		},
	};
}

// What is sent: nothing, the token or key, or the sign-in's access token.
function sent(credential: McpCredential): string | null {
	if (credential.auth === 'oauth') {
		return credential.accessToken;
	}
	if (credential.auth === 'token') {
		return credential.token;
	}
	return null;
}

/**
 * Runs `use` with what a connection's credential, read with `schema`, sends: nothing, its token or
 * key, or its sign-in's access token, refreshed as `withMcpToken` describes. Whatever else the
 * credential holds, as a custom server's address and endpoints (`custom/custom-mcp.ts`), is kept
 * beside the new tokens.
 */
export function withMcpCredential<T, C extends McpCredential>(
	serverOf: (signIn: C & OAuthCredential) => McpServer,
	connection: StoredConnection,
	schema: z.ZodType<C>,
	use: (accessToken: string | null) => Promise<Result<T, ApiError>>,
): Promise<Result<T, ApiError>> {
	return callWithToken(mcpRefresher(serverOf, schema), connection, (credential) => use(sent(credential)));
}

/**
 * Runs `use` with a built-in integration's connection's access token, or its key: a sign-in's
 * refreshed first when it is running out, and once more when the server turns it down anyway; a
 * key sent once more. A connection the server won't refresh any more, or turns down again, is
 * `credentials_rejected`, and has to be signed in to again or given a new key.
 */
export function withMcpToken<T>(server: McpServer, connection: StoredConnection, use: (accessToken: string | null) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return withMcpCredential(() => server, connection, builtInCredentialSchema, use);
}

/** Calls one of a server's tools with a connection's token, refreshed as `withMcpToken` does. */
export function callMcpToolFor(server: McpServer, connection: StoredConnection, name: string, args: Record<string, unknown>): Promise<Result<string, ApiError>> {
	return withMcpToken(server, connection, (accessToken) => callMcpTool(server, accessToken, name, args));
}

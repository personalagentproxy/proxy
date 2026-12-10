import {Err, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, type FetchError} from '@proxy/utils';

import {checkedRequest} from '../../utils/checked-request';

/**
 * Signing in to an MCP server, as the MCP spec asks of every client: OAuth 2.0 with PKCE against
 * the server's own authorization server, a client registered on the spot (Dynamic Client
 * Registration) with no secret, and refresh tokens for staying connected. Each connection keeps
 * the client it was made with, since refreshing needs it. Nothing has to be set up beforehand, so
 * a self-hosted Personal Agent Proxy connects the same way. Every request goes through
 * `checkedRequest`, since a custom server's endpoints are wherever its metadata said.
 */

/** An MCP server, as far as calling its tools goes. */
export type McpEndpoint = {
	// Its name in errors and logs: "Granola".
	name: string;
	// The server's MCP endpoint, also the resource its tokens are for unless the server's `resource`
	// says otherwise.
	url: string;
	// Initializes a session before each call, as the spec asks, for a server that may keep one. The
	// built-in servers answer without.
	handshake?: true;
	// What a tool failing means, from the text it failed with; else the server out of reach.
	toolError?: (text: string) => ApiError | null;
};

/** An MCP server and the authorization server its tokens come from. */
export type McpServer = McpEndpoint & {
	// The resource its tokens are for, where it isn't `url`: an endpoint whose address carries a
	// query of the server's own, as Cloudflare's does, has its tokens for the address without it.
	resource?: string;
	registerUrl: string;
	authorizeUrl: string;
	tokenUrl: string;
	// What is asked for at sign-in; nothing when the server names no scopes.
	scope: string;
};

/** The endpoints of a server found from its address, as the handshake cookie keeps them. */
export const mcpEndpointsSchema = z.object({
	name: z.string(),
	url: z.string(),
	registerUrl: z.string(),
	authorizeUrl: z.string(),
	tokenUrl: z.string(),
	scope: z.string(),
	handshake: z.literal(true).optional(),
});

export type McpEndpoints = z.infer<typeof mcpEndpointsSchema>;

/** A server's endpoints alone, for keeping: what `mcpEndpointsSchema` reads back. */
export function mcpEndpoints(server: McpServer): McpEndpoints {
	const {name, url, registerUrl, authorizeUrl, tokenUrl, scope, handshake} = server;
	return {name, url, registerUrl, authorizeUrl, tokenUrl, scope, ...(handshake ? {handshake} : {})};
}

const TIMEOUT_MS = 15_000;

// Refreshed a minute early, so a token doesn't run out between the check and the call.
const EXPIRY_MARGIN_MS = 60_000;

/** What a sign-in to an MCP server leaves: the client it signed in with, its tokens and the scopes it was granted, kept in the connection's credential (`mcp-credential.ts`). */
export const mcpTokensSchema = z.object({
	clientId: z.string(),
	accessToken: z.string(),
	refreshToken: z.string().nullable(),
	expiresAt: z.string().nullable(),
	scopes: z.array(z.string()).optional(),
});

export type McpTokens = z.infer<typeof mcpTokensSchema>;

const registrationSchema = z.object({client_id: z.string().min(1)});

const tokensSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().optional(),
	expires_in: z.number().optional(),
	// Left out where unchanged (RFC 6749 §5.1).
	scope: z.string().optional(),
});

// Scopes as OAuth writes them: "notes.read notes.write".
function scopeList(scope: string): string[] {
	return scope.split(' ').filter(Boolean);
}

// The OAuth errors (RFC 6749 §5.2) that say the grant, or the client this connection registered,
// is no good: a refresh token revoked or already used, a code spent, a client the server forgot.
const REJECTED_GRANT = ['invalid_grant', 'invalid_client', 'unauthorized_client'];

const oauthErrorSchema = z.object({error: z.string()});

/**
 * A server turning a request down with one of `REJECTED_GRANT` is the credential rejected; anything
 * else, a 429 or another 4xx among them, is how the request failed, leaving the credential alone.
 */
export function mcpAuthError(provider: string, error: FetchError): ApiError {
	if (error.kind === 'http' && (error.status === 400 || error.status === 401) && REJECTED_GRANT.includes(oauthErrorSchema.safeParse(error.body).data?.error ?? '')) {
		return ApiErr.credentialsRejected();
	}
	return ApiErr.providerFailed(provider, error);
}

/** Registers Personal Agent Proxy with the server for one sign-in, returning back to `redirectUri`. */
export async function registerMcpClient(server: McpServer, redirectUri: string): Promise<Result<string, ApiError>> {
	const registration = await checkedRequest(
		server.registerUrl,
		{
			method: 'POST',
			headers: {'content-type': 'application/json'},
			body: JSON.stringify({
				client_name: 'Personal Agent Proxy',
				redirect_uris: [redirectUri],
				grant_types: ['authorization_code', 'refresh_token'],
				response_types: ['code'],
				token_endpoint_auth_method: 'none',
				...(server.scope ? {scope: server.scope} : {}),
			}),
		},
		{schema: registrationSchema, timeoutMs: TIMEOUT_MS},
	);
	return registration.map(({client_id}) => client_id).mapErr((error) => ApiErr.providerFailed(server.name, error));
}

/** The server's sign-in page, coming back to `redirectUri` with `state`. */
export function mcpAuthorizeUrl(server: McpServer, args: {clientId: string; redirectUri: string; state: string; challenge: string}): string {
	const url = new URL(server.authorizeUrl);
	url.searchParams.set('response_type', 'code');
	url.searchParams.set('client_id', args.clientId);
	url.searchParams.set('redirect_uri', args.redirectUri);
	if (server.scope) {
		url.searchParams.set('scope', server.scope);
	}
	url.searchParams.set('state', args.state);
	url.searchParams.set('code_challenge', args.challenge);
	url.searchParams.set('code_challenge_method', 'S256');
	url.searchParams.set('resource', server.resource ?? server.url);
	return url.toString();
}

async function requestTokens(
	server: McpServer,
	clientId: string,
	params: Record<string, string>,
	previous: {refreshToken: string | null; scopes: string[] | undefined},
): Promise<Result<McpTokens, ApiError>> {
	const tokens = await checkedRequest(
		server.tokenUrl,
		{
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded'},
			body: new URLSearchParams({...params, client_id: clientId, resource: server.resource ?? server.url}).toString(),
		},
		{schema: tokensSchema, timeoutMs: TIMEOUT_MS},
	);
	return tokens
		.mapErr((error) => mcpAuthError(server.name, error))
		.map((value) => {
			const scopes = value.scope === undefined ? previous.scopes : scopeList(value.scope);
			return {
				clientId,
				accessToken: value.access_token,
				// A server may keep the refresh token as it is rather than send a new one.
				refreshToken: value.refresh_token ?? previous.refreshToken,
				expiresAt: value.expires_in === undefined ? null : new Date(Date.now() + value.expires_in * 1000).toISOString(),
				...(scopes === undefined ? {} : {scopes}),
			};
		});
}

/** Trades the code the server sent back for the connection's first tokens. */
export function exchangeMcpCode(server: McpServer, args: {clientId: string; redirectUri: string; code: string; verifier: string}): Promise<Result<McpTokens, ApiError>> {
	return requestTokens(
		server,
		args.clientId,
		{grant_type: 'authorization_code', code: args.code, redirect_uri: args.redirectUri, code_verifier: args.verifier},
		{refreshToken: null, scopes: server.scope ? scopeList(server.scope) : undefined},
	);
}

/** New tokens for a connection whose access token ran out; turned down once the server revoked it. */
export async function refreshMcpTokens(server: McpServer, credential: McpTokens): Promise<Result<McpTokens, ApiError>> {
	if (!credential.refreshToken) {
		return Err(ApiErr.credentialsRejected());
	}
	return requestTokens(server, credential.clientId, {grant_type: 'refresh_token', refresh_token: credential.refreshToken}, {refreshToken: credential.refreshToken, scopes: credential.scopes});
}

export function isExpiring(credential: McpTokens): boolean {
	return credential.expiresAt !== null && Date.parse(credential.expiresAt) - EXPIRY_MARGIN_MS < Date.now();
}

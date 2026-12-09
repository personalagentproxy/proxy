import {
	browserEgressViewSchema,
	browserTabOpenedSchema,
	browserViewSchema,
	type connectDatabaseBodySchema,
	type connectEmailBodySchema,
	connectionListSchema,
	connectionSchema,
	type connectMcpBodySchema,
	connectMcpSchema,
	type connectPlaidBodySchema,
	type createDriveBodySchema,
	type createVaultBodySchema,
	customMcpServerSchema,
	type editMcpServerBodySchema,
	type moveConnectionBodySchema,
	type connectWithKeyBodySchema,
	type plaidLinkTokenBodySchema,
	plaidLinkTokenSchema,
	type renameConnectionBodySchema,
	type setDefaultsBodySchema,
	type setSharingBodySchema,
} from '@proxy/contracts/connections';
import type {IntegrationId} from '@proxy/integrations';
import type {z} from 'zod';
import {apiRequest, apiSend, orgApi} from '@/client/request';

// Every call is about one organization, by its slug (`org`), as its address in the app names it.

/** The connections the person uses in the organization: their own and those shared with them. */
export function listConnections(org: string) {
	return apiRequest('GET', `${orgApi(org)}/connections`, connectionListSchema);
}

/**
 * Sets who a connection is shared with, all of it at once: every member of its organization, the
 * members named, both or nobody. Whoever is left out loses it at once.
 */
export function setConnectionSharing(
	org: string,
	connectionId: string,
	sharing: z.input<typeof setSharingBodySchema>,
) {
	return apiRequest(
		'PUT',
		`${orgApi(org)}/connections/${connectionId}/sharing`,
		connectionSchema,
		sharing,
	);
}

/** Makes a vault under the name given, beside the person's own: theirs, or, `shared`, every member's too. */
export function createVault(org: string, input: z.input<typeof createVaultBodySchema>) {
	return apiRequest('POST', `${orgApi(org)}/connections/vault`, connectionSchema, input);
}

/** Makes a drive under the name given, beside the person's own: theirs, or, `shared`, every member's too. */
export function createDrive(org: string, input: z.input<typeof createDriveBodySchema>) {
	return apiRequest('POST', `${orgApi(org)}/connections/files`, connectionSchema, input);
}

export function getConnection(org: string, connectionId: string) {
	return apiRequest('GET', `${orgApi(org)}/connections/${connectionId}`, connectionSchema);
}

export function deleteConnection(org: string, connectionId: string) {
	return apiSend('DELETE', `${orgApi(org)}/connections/${connectionId}`);
}

/** Renames a connection; an empty name is none of its own, so it shows as its integration again. */
export function renameConnection(org: string, connectionId: string, name: string) {
	return apiRequest('PUT', `${orgApi(org)}/connections/${connectionId}/name`, connectionSchema, {
		name,
	} satisfies z.input<typeof renameConnectionBodySchema>);
}

/**
 * Moves the person's connection into another organization of theirs, `to` by its slug, where it is
 * theirs alone; who it was shared with and what agents were set to do with it stay behind.
 */
export function moveConnection(org: string, connectionId: string, to: string) {
	return apiRequest('PUT', `${orgApi(org)}/connections/${connectionId}/org`, connectionSchema, {
		org: to,
	} satisfies z.input<typeof moveConnectionBodySchema>);
}

/** Turns default actions of a connection on or off; actions left out stay as they are. */
export function setConnectionDefaults(
	org: string,
	connectionId: string,
	actions: Record<string, boolean>,
) {
	return apiRequest(
		'PUT',
		`${orgApi(org)}/connections/${connectionId}/defaults`,
		connectionSchema,
		{actions} satisfies z.input<typeof setDefaultsBodySchema>,
	);
}

// `shared`: for every member of the organization rather than the person's own.
export type ConnectEmailInput = z.input<typeof connectEmailBodySchema>;

/** Signs in to the mailbox first: 422 is a wrong password, 502 a server out of reach. */
export function connectEmail(org: string, input: ConnectEmailInput) {
	return apiRequest('POST', `${orgApi(org)}/connections/email`, connectionSchema, input);
}

/** Signs in to the mailbox and saves nothing: the Test connection button. Answers 204, or the same errors as connecting. */
export function testEmail(org: string, input: ConnectEmailInput) {
	return apiSend('POST', `${orgApi(org)}/connections/email/test`, input);
}

/** A database's integration, one connected on the database form (`form: 'database'` in the catalog): Postgres, MySQL. */
export type DatabaseDialect = IntegrationId;

export type ConnectDatabaseInput = z.input<typeof connectDatabaseBodySchema>;

/** Signs in to the database first: 422 is a wrong password, 502 a server out of reach, 400 says what is wrong with the host. */
export function connectDatabase(
	org: string,
	dialect: DatabaseDialect,
	input: ConnectDatabaseInput,
) {
	return apiRequest('POST', `${orgApi(org)}/connections/${dialect}`, connectionSchema, input);
}

/** Signs in to the database and saves nothing: the Test connection button. Answers 204, or the same errors as connecting. */
export function testDatabase(org: string, dialect: DatabaseDialect, input: ConnectDatabaseInput) {
	return apiSend('POST', `${orgApi(org)}/connections/${dialect}/test`, input);
}

/**
 * Connects a custom MCP server by its address, with a token where the server takes one: the new
 * connection, or that the server asks for a sign-in, begun, with the server's sign-in page for the
 * browser to go to; it comes back to the new connection, or to the welcome flow's page for it
 * (`returnTo`). A 400 says what is wrong with the address, 422 that the token was turned down, 502
 * that the server could not be reached.
 */
export function connectMcp(org: string, input: z.input<typeof connectMcpBodySchema>) {
	return apiRequest('POST', `${orgApi(org)}/connections/mcp`, connectMcpSchema, input);
}

/**
 * Connects an integration that takes an API key, Cloudflare, Exa, Linear or Parallel, with one,
 * checked with the service first: a new connection, or, with `connection`, that connection given
 * the key, its name kept. 422 is a key the service turned down, 502 the service out of reach, 400
 * says what is wrong with the key.
 */
export function connectWithKey(
	org: string,
	integrationId: IntegrationId,
	input: z.input<typeof connectWithKeyBodySchema>,
) {
	return apiRequest('POST', `${orgApi(org)}/connections/${integrationId}`, connectionSchema, input);
}

/** The custom MCP server a connection reaches, for whoever may change it: its address without the query, and how it is signed in to. */
export function getMcpServer(org: string, connectionId: string) {
	return apiRequest(
		'GET',
		`${orgApi(org)}/connections/${connectionId}/server`,
		customMcpServerSchema,
	);
}

/**
 * Moves a custom MCP connection to another address or token, answered as connecting is: the
 * connection, or the sign-in the server asks for, begun, which comes back to it. `url` left out
 * keeps the address, `token` left out the token, `null` drops it. A 400 says what is wrong, 409 that
 * another connection has the address, 422 that the token was turned down, 502 that the server could
 * not be reached.
 */
export function editMcpServer(
	org: string,
	connectionId: string,
	input: z.input<typeof editMcpServerBodySchema>,
) {
	return apiRequest(
		'PUT',
		`${orgApi(org)}/connections/${connectionId}/server`,
		connectMcpSchema,
		input,
	);
}

/** Asks a custom MCP server for its tools again and keeps the new list. */
export function refreshMcpTools(org: string, connectionId: string) {
	return apiRequest('POST', `${orgApi(org)}/connections/${connectionId}/tools`, connectionSchema);
}

/**
 * A Link token for Plaid Link: a new bank, or, with `connectionId`, signing in again to the bank of
 * that connection. A 400 says Plaid isn't set up on the server, or what Plaid refused.
 */
export function createPlaidLinkToken(org: string, connectionId?: string) {
	return apiRequest(
		'POST',
		`${orgApi(org)}/connections/plaid/link-token`,
		plaidLinkTokenSchema,
		(connectionId === undefined ? {} : {connectionId}) satisfies z.input<
			typeof plaidLinkTokenBodySchema
		>,
	);
}

/** Connects the bank Plaid Link signed in to, by the public token it answered with, the person's own or every member's. */
export function connectPlaid(org: string, publicToken: string, shared = false) {
	return apiRequest('POST', `${orgApi(org)}/connections/plaid`, connectionSchema, {
		publicToken,
		...(shared ? {shared} : {}),
	} satisfies z.input<typeof connectPlaidBodySchema>);
}

/** The tabs open in a browser profile's browser, none where it has none open. */
export function getBrowser(org: string, connectionId: string) {
	return apiRequest('GET', `${orgApi(org)}/connections/${connectionId}/browser`, browserViewSchema);
}

/** Sets whether the profile's browsers started from now on browse from the person's computer. */
export function setBrowserEgress(org: string, connectionId: string, on: boolean) {
	return apiRequest(
		'PUT',
		`${orgApi(org)}/connections/${connectionId}/browser/egress`,
		browserEgressViewSchema,
		{on},
	);
}

/** Opens a tab of the person's own in the profile's browser, on a blank page, to sign in to sites in. */
export function openBrowserTab(org: string, connectionId: string) {
	return apiRequest(
		'POST',
		`${orgApi(org)}/connections/${connectionId}/browser/tabs`,
		browserTabOpenedSchema,
	);
}

/** Takes an agent's tab to drive it at once, the agent refused in it until it is given back. */
export function takeBrowserTab(org: string, connectionId: string, tabId: string) {
	return apiSend('POST', `${orgApi(org)}/connections/${connectionId}/browser/tabs/${tabId}/take`);
}

/** Saves what the browser holds as the profile's and closes the person's tab, or gives an agent's, handed over or taken, back. */
export function finishBrowserTab(org: string, connectionId: string, tabId: string) {
	return apiSend('POST', `${orgApi(org)}/connections/${connectionId}/browser/tabs/${tabId}/done`);
}

/**
 * Gives an agent's tab, handed over or taken, back without the person doing what it asked: saved and
 * given back as `finishBrowserTab` does, the agent told the step wasn't done.
 */
export function skipBrowserTab(org: string, connectionId: string, tabId: string) {
	return apiSend('POST', `${orgApi(org)}/connections/${connectionId}/browser/tabs/${tabId}/skip`);
}

/** Closes a tab of the person's, saving what the browser holds first, as every close does. */
export function closeBrowserTab(org: string, connectionId: string, tabId: string) {
	return apiSend('DELETE', `${orgApi(org)}/connections/${connectionId}/browser/tabs/${tabId}`);
}

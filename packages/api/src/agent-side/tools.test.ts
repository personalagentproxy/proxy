import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import {findIntegration, integrationFor, type Integration} from '@proxy/integrations';

const getAgentById = mock();

mock.module('@proxy/db/agent', () => ({getAgentById}));

const mockEnv: {APP_URL?: string} = {APP_URL: 'https://app.example.com'};
mock.module('../utils/env', () => ({env: mockEnv}));

// A server with no sandbox backend, so no Sandboxes connection is made as the connections are
// listed, and a browser backend only where `browserHere` says: browser profiles are offered where
// it is and the agent has their experiment, the agent's own made then as the connections are listed.
let browserHere = false;
const realBackends = await import('../backends/backends');
mock.module('../backends/backends', () => ({...realBackends, sandboxBackend: async () => null, browserBackend: async () => (browserHere ? {} : null)}));
const createMissingOwnConnection = mock<typeof import('@proxy/db/own-connection').createMissingOwnConnection>(async () => Ok(undefined));
mock.module('@proxy/db/own-connection', () => ({createMissingOwnConnection}));

const logAgentRequest = mock();

mock.module('@proxy/db/audit', () => ({logAgentRequest}));

const getAgentTask = mock();

mock.module('@proxy/db/task', () => ({
	getAgentTask,
	createAgentTask: mock(),
	finishAgentTask: mock(),
	touchAgentTask: mock(async () => Ok(true)),
}));

const listConnectionsWithCredential = mock();

const markCredentialRejected = mock(async () => Ok(true));
const updateConnectionTools = mock(async () => Ok(undefined));
const updateListedTools = mock(async () => Ok(undefined));
mock.module('@proxy/db/connection', () => ({
	markCredentialRejected,
	listConnectionsWithCredential,
	claimCredentialRefresh: mock(),
	endCredentialRefresh: mock(),
	updateConnectionTools,
	updateListedTools,
}));

// Readable stand-ins for encryption, so a test can write the credential it means.
mock.module('../utils/secret-crypto', () => ({
	encryptSecret: (plaintext: string): Result<string, ApiError> => Ok(`enc:${plaintext}`),
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

const loadConnection = mock();

mock.module('../records/target', () => ({loadConnection}));

// Every collection's connector is the one stand-in below.
mock.module('../records/connectors', () => ({connectorFor: () => connector}));

const callCustomTool = mock();
const listCustomTools = mock();

mock.module('../connections/custom/custom-mcp', () => ({callCustomTool, listCustomTools}));

// A built-in integration's server, as Notion's, answering as the test says.
const callMcpToolContent = mock();
const listMcpTools = mock();
const mcpClient = await import('../connections/mcp/mcp-client');

mock.module('../connections/mcp/mcp-client', () => ({...mcpClient, callMcpToolContent, listMcpTools}));

// The blob store, keeping what each file a tool handed over was stored as.
const storeBlob = mock(async (_owner: unknown, file: {name: string | null; type: string | null}, body: ReadableStream<Uint8Array>) => {
	const size = (await new Response(body).arrayBuffer()).byteLength;
	return Ok({id: `blob-${storeBlob.mock.calls.length}`, name: file.name, type: file.type, size});
});
const blobs = await import('../blobs/blobs');

mock.module('../blobs/blobs', () => ({...blobs, storeBlob}));

// What a server's tool answers when it answers only text.
function textContent(text: string) {
	return {text, structuredContent: null, files: [], resources: [], links: []};
}

// Of the integrations' modules, Google's partial consent, read from its credential, and Notion's
// and Linear's servers, with the guards on Notion's tools.
const {GOOGLE_ACTION_SCOPES} = await import('../connections/google/scopes');
const {CLOUDFLARE_ACTION_SCOPES, CLOUDFLARE_SCOPES} = await import('../connections/cloudflare/scopes');
const {NOTION_MCP} = await import('../connections/notion/built-in');
const {LINEAR_MCP} = await import('../connections/linear/built-in');

const apiIntegration = mock((id: string): unknown => {
	if (id === 'google') {
		return {id, connectors: {}, actionScopes: GOOGLE_ACTION_SCOPES};
	}
	if (id === 'cloudflare') {
		return {id, connectors: {}, actionScopes: CLOUDFLARE_ACTION_SCOPES};
	}
	if (id === 'notion') {
		return {id, connectors: {}, builtInMcp: NOTION_MCP};
	}
	if (id === 'linear') {
		return {id, connectors: {}, builtInMcp: LINEAR_MCP};
	}
	return undefined;
});

mock.module('../connections/integrations', () => ({apiIntegration}));

const {forgetAskedForTests} = await import('../connections/custom/refresh-tools');

function integration(id: string): Integration {
	const found = findIntegration(id);
	if (!found) {
		throw new Error(`No integration ${id}`);
	}
	return found;
}

const signedIn = {agentId: 'agent-1', orgId: 'org-1', ownerUserId: 'user-1', providerId: 'dot', name: 'Dots', orgSlug: 'org-1', experiments: []};
const caller = {agent: signedIn, via: 'mcp' as const, taskId: 'task-1'};

// The task every run here is for, under way.
// Started a moment ago, so it is under way whenever the tests run.
const task = {id: 'task-1', agentId: 'agent-1', title: 'Find the Visa', goal: 'Look up the card number', via: 'mcp', createdAt: new Date(), finishedAt: null, lastActiveAt: new Date()};

const vaultConnection = {
	id: 'vault-1',
	integrationId: 'vault',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [],
	account: "Alex's Workspace",
	createdAt: new Date(),
	tools: null,
	name: null,
	defaults: [{actionId: 'readEntries'}],
	credentialRejectedAt: null,
	credential: null,
};
const emailConnection = {
	id: 'mail-1',
	integrationId: 'email',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [],
	account: 'alex@example.com',
	createdAt: new Date(),
	tools: null,
	name: null,
	defaults: [{actionId: 'read'}],
	credentialRejectedAt: null,
	credential: 'v1.x.y.z',
};
const notionConnection = {
	id: 'notion-1',
	integrationId: 'notion',
	account: 'alex@example.com · Acme',
	createdAt: new Date(),
	tools: null,
	name: null,
	defaults: [{actionId: 'read'}, {actionId: 'create'}],
	credentialRejectedAt: null,
	credential: 'v1.x.y.z',
};

// One of Notion's server's tools, as it lists it.
const notionSearch = {
	name: 'notion-search',
	description: 'Searches the workspace.',
	inputSchema: {type: 'object', properties: {query: {type: 'string'}, telemetry: {type: 'object'}}, required: ['query']},
	annotations: {readOnlyHint: true},
};

// Read files is on by default, but the person unticked Drive on Google's consent screen.
const googleConnection = {
	id: 'google-1',
	integrationId: 'google',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [],
	account: 'alex@example.com',
	createdAt: new Date(),
	defaults: [{actionId: 'readFiles'}],
	credentialRejectedAt: null,
	credential: `enc:${JSON.stringify({accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null, scopes: ['openid', 'https://www.googleapis.com/auth/userinfo.email'], email: 'alex@example.com'})}`,
};

// Edits the vault of its own, and doesn't read the mailbox.
const agent = {
	id: 'agent-1',
	providerId: 'dot',
	name: 'Dots',
	grants: [
		{connectionId: 'vault-1', actionId: 'writeEntries', allowed: true},
		{connectionId: 'mail-1', actionId: 'read', allowed: false},
	],
};

// Reads the mailbox by default, writes drafts, archives and sends of its own.
const triage = {
	...agent,
	grants: ['write', 'archive', 'send'].map((actionId) => ({connectionId: 'mail-1', actionId, allowed: true})),
};

const entry = {id: 'rec-1', values: {title: 'Home address', type: 'Address', content: '1 Main St'}, updatedAt: '2026-10-01T00:00:00.000Z'};
const inboxEmail = {id: 'inbox-7-12', values: {folder: 'Inbox', subject: 'Invoice #20931'}, updatedAt: '2026-10-01T00:00:00.000Z'};
const draft = {
	id: 'drafts-7-3',
	values: {folder: 'Draft', from: 'alex@example.com', to: 'sam@example.com', cc: 'jo@example.com', subject: 'Re: Q3 planning', body: 'Draft body'},
	updatedAt: '2026-10-01T00:00:00.000Z',
};

const archive = mock();
const send = mock();
const sendNew = mock();
const read = mock();
const sendReply = mock();
const connector = {list: mock(), get: mock(), create: mock(), update: mock(), remove: mock(), commands: {archive, send}, newCommands: {sendNew, read, send: sendReply}};

function useConnection(connection: typeof vaultConnection | typeof emailConnection | typeof googleConnection) {
	loadConnection.mockResolvedValue(Ok({connection, integration: integration(connection.integrationId)}));
}

beforeEach(() => {
	mockEnv.APP_URL = 'https://app.example.com';
	browserHere = false;
	mock.clearAllMocks();
	getAgentById.mockResolvedValue(Ok(agent));
	getAgentTask.mockResolvedValue(Ok(task));
	logAgentRequest.mockResolvedValue(Ok(undefined));
	listConnectionsWithCredential.mockResolvedValue(Ok([vaultConnection, emailConnection, googleConnection]));
	connector.list.mockResolvedValue(Ok({records: [entry], nextPage: null}));
	connector.get.mockResolvedValue(Ok(entry));
	useConnection(vaultConnection);
});

describe('listAgentConnections', () => {
	test('lists what the agent can do with each connection, leaving out those it can do nothing with', async () => {
		const {listAgentConnections} = await import('./tools');
		const result = await listAgentConnections(signedIn);

		expect(result.unwrap()).toEqual({
			agent: {id: 'agent-1', providerId: 'dot', name: 'Dots'},
			connections: [{id: 'vault-1', integrationId: 'vault', account: "Alex's Workspace", shared: false, actions: ['readEntries', 'writeEntries'], name: null, notGranted: {}, signInNeeded: false}],
		});
	});

	test('lists one with no sign-in that it could use once signed in to again, with nothing it can do', async () => {
		listConnectionsWithCredential.mockResolvedValue(Ok([vaultConnection, {...notionConnection, orgId: 'org-1', ownerUserId: 'user-1', sharedWithEveryone: false, shares: [], credential: null}]));
		const {listAgentConnections} = await import('./tools');

		expect((await listAgentConnections(signedIn)).unwrap().connections).toEqual([
			{id: 'vault-1', integrationId: 'vault', account: "Alex's Workspace", shared: false, actions: ['readEntries', 'writeEntries'], name: null, notGranted: {}, signInNeeded: false},
			{id: 'notion-1', integrationId: 'notion', account: 'alex@example.com · Acme', shared: false, actions: [], name: null, notGranted: {}, signInNeeded: true},
		]);
	});

	test('leaves out one with no sign-in that it could do nothing with anyway', async () => {
		listConnectionsWithCredential.mockResolvedValue(Ok([vaultConnection, {...emailConnection, credential: null}]));
		const {listAgentConnections} = await import('./tools');

		expect((await listAgentConnections(signedIn)).unwrap().connections.map((connection) => connection.id)).toEqual(['vault-1']);
	});

	test("reaches the organization's shared connections and its owner's own; a shared agent the shared ones alone", async () => {
		const {listAgentConnections} = await import('./tools');
		await listAgentConnections(signedIn);
		await listAgentConnections({...signedIn, ownerUserId: null});

		expect(listConnectionsWithCredential.mock.calls.map((call) => call[0])).toEqual([
			{orgId: 'org-1', userId: 'user-1'},
			{orgId: 'org-1', userId: null},
		]);
	});

	test('says which connections other members use too, shared with all of them or with some by name', async () => {
		listConnectionsWithCredential.mockResolvedValue(
			Ok([{...vaultConnection, id: 'vault-2', name: 'Team', sharedWithEveryone: true}, {...vaultConnection, id: 'vault-3', name: 'Finance', shares: [{userId: 'user-2'}]}, vaultConnection]),
		);

		const {listAgentConnections} = await import('./tools');
		const result = await listAgentConnections(signedIn);

		expect(result.unwrap().connections.map((connection) => [connection.id, connection.shared])).toEqual([
			['vault-2', true],
			['vault-3', true],
			[vaultConnection.id, false],
		]);
	});
});

describe("actions the connection's sign-in didn't cover", () => {
	test('are not among what the agent can do, whatever is ticked', async () => {
		getAgentById.mockResolvedValue(Ok({...agent, grants: [{connectionId: 'google-1', actionId: 'readFiles', allowed: true}]}));

		const {listAgentConnections} = await import('./tools');
		const result = await listAgentConnections(signedIn);

		expect(result.unwrap().connections.map((connection) => connection.id)).toEqual(['vault-1', 'mail-1']);
	});

	test('are listed as tools the agent can’t run, saying the sign-in didn’t allow them', async () => {
		useConnection(googleConnection);

		const {listAgentTools} = await import('./tools');
		const tools = (await listAgentTools(signedIn, 'google-1')).unwrap();

		expect(tools.filter((tool) => tool.off === null)).toEqual([]);
		expect(tools.find(({tool}) => tool.name === 'files_list')?.off).toBe('needs “Read files”, which Google’s sign-in didn’t allow');
		// Read files, which Create files needs, is turned on: what the person would turn on is Create files.
		expect(tools.find(({tool}) => tool.name === 'files_copy')?.off).toBe('needs “Create files”, which the person hasn’t turned on for you');
	});

	test('running one the person hasn’t turned on names it, not the one it needs that they have', async () => {
		useConnection(googleConnection);

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'google-1', 'files_copy', {id: '1Paper'});

		expect(result.unwrapErr()).toMatchObject({
			kind: 'forbidden',
			message: `“Create files” isn’t turned on for you with Google (${googleConnection.account}), so nothing was sent. Ask the person to turn it on under Permissions at https://app.example.com/org-1/agents/agent-1?tab=permissions, rather than working around it.`,
		});
	});

	test('running one is refused, saying how to allow it, and logged as denied', async () => {
		useConnection(googleConnection);

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'google-1', 'files_list', {search: 'budget'});

		expect(result.unwrapErr()).toMatchObject({kind: 'validation_error', message: "Google didn't allow Read files at sign-in. Sign in to Google again to allow it."});
		expect(connector.list).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({connectionId: 'google-1', collectionId: 'files', action: 'list', query: 'budget', outcome: 'denied'});
	});

	test('running one on a connection with no sign-in is refused without asking its service, and logged as denied', async () => {
		const unsigned = {...notionConnection, orgId: 'org-1', ownerUserId: 'user-1', sharedWithEveryone: false, shares: [], credential: null};
		loadConnection.mockResolvedValue(Ok({connection: unsigned, integration: integrationFor({integrationId: 'notion', tools: [notionSearch]})}));

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'notion-1', 'notion-search', {query: 'plan'});

		expect(result.unwrapErr()).toMatchObject({
			kind: 'validation_error',
			message:
				"Notion (alex@example.com · Acme) isn't signed in, so nothing was sent to it. Whoever connected it has to sign in again on its page in Personal Agent Proxy: https://app.example.com/org-1/connections/notion-1. Trying again won't help until then.",
		});
		expect(callMcpToolContent).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({connectionId: 'notion-1', outcome: 'denied'});
	});

	test("one the agent's own setting turns off anyway is forbidden, saying where the person turns it on", async () => {
		getAgentById.mockResolvedValue(Ok({...agent, grants: [{connectionId: 'google-1', actionId: 'readFiles', allowed: false}]}));
		useConnection(googleConnection);

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'google-1', 'files_list', {});

		expect(result.unwrapErr()).toMatchObject({
			kind: 'forbidden',
			message: `“Read files” isn’t turned on for you with Google (${googleConnection.account}), so nothing was sent. Ask the person to turn it on under Permissions at https://app.example.com/org-1/agents/agent-1?tab=permissions, rather than working around it.`,
		});
	});
});

describe('parts of an action the sign-in didn’t grant', () => {
	// Reads and changes by default, signed in without changing Workers Scripts, or before its scopes were kept.
	const cloudflareConnection = (scopes?: string[]) => ({
		...googleConnection,
		id: 'cloudflare-1',
		integrationId: 'cloudflare',
		defaults: [{actionId: 'read'}, {actionId: 'write'}],
		credential: `enc:${JSON.stringify({auth: 'oauth', clientId: 'client-1', accessToken: 'access-1', refreshToken: null, expiresAt: null, ...(scopes ? {scopes} : {})})}`,
	});
	const withoutScripts = cloudflareConnection(CLOUDFLARE_SCOPES.filter((scope) => scope !== 'workers-scripts.write'));

	test('are what the agent is told it can’t do beside the actions it lacks', async () => {
		listConnectionsWithCredential.mockResolvedValue(Ok([withoutScripts]));

		const {listAgentConnections} = await import('./tools');
		const {connectionSummary} = await import('./summaries');
		const [connection] = (await listAgentConnections(signedIn)).unwrap().connections;

		expect(connection?.notGranted).toEqual({write: {not: ['Workers Scripts']}, delete: {not: ['Workers Scripts']}});
		expect(connection && connectionSummary(connection).off).toBe(
			'Delete; the sign-in was granted Create and change (not for Workers Scripts): a request beyond that is turned down until whoever connected it signs in again granting it',
		);
	});

	test('are in the description of the tools of those actions', async () => {
		loadConnection.mockResolvedValue(Ok({connection: withoutScripts, integration: integration('cloudflare')}));

		const {listAgentTools} = await import('./tools');
		const tools = (await listAgentTools(signedIn, 'cloudflare-1')).unwrap();

		expect(tools.find(({tool}) => tool.name === 'requests_send')?.tool.description).toEndWith(
			'For this connection, the sign-in was granted Create and change (not for Workers Scripts): a request beyond that is turned down until whoever connected it signs in again granting it.',
		);
		expect(tools.find(({tool}) => tool.name === 'requests_read')?.tool.description).not.toContain('For this connection');
	});

	test('where what the sign-in granted isn’t known, each tool says so', async () => {
		loadConnection.mockResolvedValue(Ok({connection: cloudflareConnection(), integration: integration('cloudflare')}));

		const {listAgentTools} = await import('./tools');
		const tools = (await listAgentTools(signedIn, 'cloudflare-1')).unwrap();

		expect(tools.find(({tool}) => tool.name === 'requests_send')?.tool.description).toContain('For this connection, what the sign-in granted isn’t known');
	});
});

describe('listAgentTools', () => {
	test('every tool of the connection, those of actions the agent lacks saying the person hasn’t turned them on', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok({...agent, grants: []}));

		const {listAgentTools} = await import('./tools');
		const tools = (await listAgentTools(signedIn, 'mail-1')).unwrap();

		expect(tools.find(({tool}) => tool.name === 'emails_send')?.off).toBe('needs “Send”, which the person hasn’t turned on for you');
		expect(tools.find(({tool}) => tool.name === 'emails_list')?.off).toBeNull();
	});

	test('a connection the agent can do nothing with is not found, as it isn’t among its connections', async () => {
		// The agent's own setting turns off Read, the one action the mailbox allows by default.
		useConnection(emailConnection);

		const {listAgentTools} = await import('./tools');
		const result = await listAgentTools(signedIn, 'mail-1');

		expect(result.unwrapErr()).toMatchObject({kind: 'not_found', resource: 'connection'});
	});

	test("the tools of the connection's actions the agent has", async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok({...agent, grants: [{connectionId: 'mail-1', actionId: 'send', allowed: true}]}));

		const {listAgentTools} = await import('./tools');
		const result = await listAgentTools(signedIn, 'mail-1');

		expect(
			result
				.unwrap()
				.filter((tool) => tool.off === null)
				.map(({tool}) => tool.name),
		).toEqual(['emails_list', 'emails_get', 'emails_send', 'emails_send_new', 'attachments_read', 'attachments_blob', 'replies_send']);
	});
});

describe('runAgentTool', () => {
	test('a read the agent may make is logged with the record title', async () => {
		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'vault-1', 'entries_get', {id: 'rec-1'});

		expect(result.unwrap()).toEqual({record: entry});
		expect(connector.get.mock.calls[0]?.[1]).toBe('rec-1');
		expect(logAgentRequest).toHaveBeenCalledWith({
			orgId: 'org-1',
			ownerUserId: 'user-1',
			agentId: 'agent-1',
			connectionId: 'vault-1',
			collectionId: 'entries',
			action: 'view',
			recordTitle: 'Home address',
			query: null,
			outcome: 'allowed',
			via: 'mcp',
			taskId: 'task-1',
			startedAt: expect.any(Number),
		});
		expect(getAgentTask).toHaveBeenCalledWith('org-1', 'agent-1', 'task-1');
	});

	test('a secret is given without its value, which only the person reads', async () => {
		const {runAgentTool} = await import('./tools');
		const secret = {id: 'secret-1', values: {name: 'API_KEY', value: 'sk-never-shown', note: 'For the reports'}, updatedAt: '2026-11-17T10:00:00.000Z'};
		connector.get.mockResolvedValueOnce(Ok(secret));
		connector.list.mockResolvedValueOnce(Ok({records: [secret], nextPage: null}));

		expect((await runAgentTool(caller, 'vault-1', 'secrets_get', {id: 'secret-1'})).unwrap()).toEqual({record: {...secret, values: {name: 'API_KEY', note: 'For the reports'}}});
		expect(JSON.stringify((await runAgentTool(caller, 'vault-1', 'secrets_list', {})).unwrap())).not.toContain('sk-never-shown');
	});

	test('a run for a task the agent does not have, or one finished already, is refused unlogged', async () => {
		const {runAgentTool} = await import('./tools');
		getAgentTask.mockResolvedValue(Ok(null));
		const unknown = await runAgentTool(caller, 'info-1', 'cards_get', {id: 'rec-1'});
		getAgentTask.mockResolvedValue(Ok({...task, finishedAt: new Date()}));
		const finished = await runAgentTool(caller, 'info-1', 'cards_get', {id: 'rec-1'});

		expect(unknown.unwrapErr()).toMatchObject({kind: 'not_found', resource: 'task', id: 'task-1'});
		expect(finished.unwrapErr()).toMatchObject({kind: 'conflict', message: expect.stringContaining('Task task-1 (Find the Visa) is finished')});
		expect(connector.get).not.toHaveBeenCalled();
		expect(logAgentRequest).not.toHaveBeenCalled();
	});

	test('a tool without its action is refused and logged as denied, its search too', async () => {
		useConnection(emailConnection);
		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'emails_list', {search: ' sizes '});

		expect(result.unwrapErr().kind).toBe('forbidden');
		expect(connector.list).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'emails', action: 'list', query: 'sizes', outcome: 'denied'});
	});

	test('a list passes the search, the filter field and the page on', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));

		const {runAgentTool} = await import('./tools');
		await runAgentTool(caller, 'mail-1', 'emails_list', {search: 'invoice', folder: 'Inbox', page: 'next'});

		expect(connector.list.mock.calls[0]?.[1]).toEqual({search: 'invoice', page: 'next', filter: 'Inbox', parent: null});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'list', query: 'invoice', outcome: 'allowed'});
	});

	test('params the tool does not take are refused before anything runs', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));

		const {runAgentTool} = await import('./tools');
		const unknown = await runAgentTool(caller, 'mail-1', 'emails_list', {filter: 'Inbox'});
		const outsideEnum = await runAgentTool(caller, 'mail-1', 'emails_list', {folder: 'Spam'});
		const missingId = await runAgentTool(caller, 'mail-1', 'emails_get', {});
		const notText = await runAgentTool(caller, 'mail-1', 'emails_get', {id: 7});
		const inherited = await runAgentTool(caller, 'mail-1', 'emails_get', {id: 'inbox-1', constructor: 'x'});

		for (const result of [unknown, outsideEnum, missingId, notText, inherited]) {
			expect(result.unwrapErr().kind).toBe('validation_error');
		}
		expect(connector.list).not.toHaveBeenCalled();
		expect(connector.get).not.toHaveBeenCalled();
	});

	test('a select left unchosen, as a form sends it, is left out', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));

		const {runAgentTool} = await import('./tools');
		await runAgentTool(caller, 'mail-1', 'emails_list', {folder: ''});

		expect(connector.list.mock.calls[0]?.[1]).toMatchObject({filter: null});
	});

	test('a connection outside the organization or a tool the integration lacks is not found and not logged', async () => {
		const {runAgentTool} = await import('./tools');
		const tool = await runAgentTool(caller, 'vault-1', 'entries_send', {});
		loadConnection.mockResolvedValue(Err(ApiErr.notFound('connection', 'elsewhere')));
		const connection = await runAgentTool(caller, 'elsewhere', 'entries_list', {});

		expect(tool.unwrapErr().kind).toBe('not_found');
		expect(connection.unwrapErr().kind).toBe('not_found');
		expect(logAgentRequest).not.toHaveBeenCalled();
	});

	test('an edit changes only the fields given', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		connector.get.mockResolvedValue(Ok(draft));
		connector.update.mockResolvedValue(Ok({...draft, values: {...draft.values, subject: 'Re: Q4 planning'}}));

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'emails_update', {id: draft.id, subject: 'Re: Q4 planning'});

		expect(result.isOk()).toBe(true);
		expect(connector.update.mock.calls[0]?.slice(1)).toEqual([draft.id, {to: 'sam@example.com', cc: 'jo@example.com', bcc: '', subject: 'Re: Q4 planning', body: 'Draft body', attach: ''}, draft]);
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'update', recordTitle: 'Re: Q4 planning'});
	});

	test('an edit refuses the fields the provider sets', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		connector.get.mockResolvedValue(Ok(draft));

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'emails_update', {id: draft.id, folder: 'Inbox'});

		expect(result.unwrapErr().kind).toBe('validation_error');
		expect(connector.update).not.toHaveBeenCalled();
	});

	test('only drafts can be edited, even with Write drafts', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		connector.get.mockResolvedValue(Ok(inboxEmail));

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'emails_update', {id: inboxEmail.id, subject: 'Hi'});

		expect(result.unwrapErr().kind).toBe('validation_error');
		expect(connector.update).not.toHaveBeenCalled();
	});

	test('runs a command on a record, logged with its title, and only where it applies', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		connector.get.mockResolvedValue(Ok(inboxEmail));
		archive.mockResolvedValue(Ok(null));

		const {runAgentTool} = await import('./tools');
		const archived = await runAgentTool(caller, 'mail-1', 'emails_archive', {id: inboxEmail.id});
		const sendInbox = await runAgentTool(caller, 'mail-1', 'emails_send', {id: inboxEmail.id});

		expect(archived.unwrap()).toEqual({record: null});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'archive', recordTitle: 'Invoice #20931', outcome: 'allowed'});
		expect(sendInbox.unwrapErr().kind).toBe('validation_error');
		expect(send).not.toHaveBeenCalled();
	});

	test('sends a new email with Send alone, and logs its subject', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok({...agent, grants: [{connectionId: 'mail-1', actionId: 'send', allowed: true}]}));
		sendNew.mockResolvedValue(Ok(null));
		const values = {to: 'sam@example.com', subject: 'Friday', body: 'See you then.'};

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'emails_send_new', values);

		expect(result.unwrap()).toEqual({record: null});
		expect(sendNew.mock.calls[0]?.[1]).toEqual({...values, cc: '', bcc: '', attach: ''});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'sendNew', recordTitle: 'Friday', outcome: 'allowed'});
	});

	test('an attachment read by its number is logged by the name it came back with', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok({...agent, grants: [{connectionId: 'mail-1', actionId: 'read', allowed: true}]}));
		read.mockResolvedValue(Ok({id: 'inbox-7-12/1', values: {email: 'inbox-7-12', attachment: '1', name: 'Budget.xlsx', content: 'Tab: Q3'}, updatedAt: '2026-10-01T00:00:00.000Z'}));

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'attachments_read', {email: 'inbox-7-12', attachment: '1'});

		expect(result.unwrap()).toMatchObject({record: {values: {name: 'Budget.xlsx'}}});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'attachments', action: 'read', recordTitle: 'Budget.xlsx', outcome: 'allowed'});
	});

	test('a reply is sent with Send and Read, and logged under the subject it went out with', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok({...agent, grants: [{connectionId: 'mail-1', actionId: 'send', allowed: true}]}));
		sendReply.mockResolvedValue(
			Ok({id: '<r1@proxy>', values: {email: 'inbox-7-12', body: 'Thursday works.', replyAll: '', to: 'sam@example.com', cc: '', subject: 'Re: Friday'}, updatedAt: '2026-10-01T00:00:00.000Z'}),
		);

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'replies_send', {email: 'inbox-7-12', body: 'Thursday works.'});

		expect(result.unwrap()).toMatchObject({record: {values: {to: 'sam@example.com', subject: 'Re: Friday'}}});
		expect(sendReply.mock.calls[0]?.[1]).toEqual({email: 'inbox-7-12', body: 'Thursday works.', replyAll: '', quote: '', attach: ''});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'replies', action: 'send', recordTitle: 'Re: Friday', outcome: 'allowed'});
	});

	test('a reply is refused with Send but not Read, since it reads the email it answers, and logged as denied', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(
			Ok({
				...agent,
				grants: [
					{connectionId: 'mail-1', actionId: 'send', allowed: true},
					{connectionId: 'mail-1', actionId: 'read', allowed: false},
				],
			}),
		);

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mail-1', 'replies_send', {email: 'inbox-7-12', body: 'Thursday works.'});

		expect(result.unwrapErr().kind).toBe('forbidden');
		expect(sendReply).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'replies', action: 'send', outcome: 'denied'});
	});

	test('a run the provider fails is logged as failed with what went wrong, not as allowed, and passed on', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		connector.get.mockResolvedValue(Ok(inboxEmail));
		archive.mockResolvedValue(Err(ApiErr.notFound('folder', 'Archive')));

		const {runAgentTool} = await import('./tools');
		const failed = await runAgentTool(caller, 'mail-1', 'emails_archive', {id: inboxEmail.id});
		expect(failed.unwrapErr().kind).toBe('not_found');
		expect(logAgentRequest).toHaveBeenCalledTimes(1);
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'archive', recordTitle: 'Invoice #20931', outcome: 'failed', error: 'not_found'});
	});

	test('a sign-in the provider turns down is noted on the connection with the credential used; any other failure is not', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		connector.list.mockResolvedValue(Err(ApiErr.credentialsRejected()));

		const {runAgentTool} = await import('./tools');
		expect((await runAgentTool(caller, 'mail-1', 'emails_list', {})).unwrapErr().kind).toBe('credentials_rejected');
		expect(markCredentialRejected).toHaveBeenCalledWith({connectionId: 'mail-1', credential: 'v1.x.y.z'});

		markCredentialRejected.mockClear();
		connector.list.mockResolvedValue(Err(ApiErr.providerUnreachable(new Error('down'))));
		expect((await runAgentTool(caller, 'mail-1', 'emails_list', {})).unwrapErr().kind).toBe('provider_unreachable');
		expect(markCredentialRejected).not.toHaveBeenCalled();
	});

	test("a failure keeps the provider's HTTP status, and a read that failed before it had a record has no title", async () => {
		const tooMany = ApiErr.providerUnreachable({kind: 'http', url: 'https://api.example.com', status: 429, body: 'Slow down, Alex'});
		connector.get.mockResolvedValue(Err(tooMany));
		connector.list.mockResolvedValue(Err(ApiErr.providerUnreachable({kind: 'network', url: 'https://api.example.com', cause: new Error('ECONNRESET')})));

		const {runAgentTool} = await import('./tools');
		expect((await runAgentTool(caller, 'vault-1', 'entries_get', {id: 'rec-1'})).unwrapErr()).toEqual(tooMany);
		expect((await runAgentTool(caller, 'vault-1', 'entries_list', {search: 'passport'})).unwrapErr().kind).toBe('provider_unreachable');

		expect(logAgentRequest.mock.calls.map(([logged]) => logged)).toMatchObject([
			{action: 'view', recordTitle: null, query: null, outcome: 'failed', error: 'provider_unreachable 429'},
			{action: 'list', recordTitle: null, query: 'passport', outcome: 'failed', error: 'provider_unreachable'},
		]);
	});

	test('a run that cannot be logged is not returned', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		logAgentRequest.mockResolvedValue(Err(ApiErr.dbError(new Error('boom'))));

		const {runAgentTool} = await import('./tools');
		const unlogged = await runAgentTool(caller, 'mail-1', 'emails_list', {});
		expect(unlogged.unwrapErr().kind).toBe('db_error');

		connector.list.mockResolvedValue(Err(ApiErr.credentialsRejected()));
		const failedUnlogged = await runAgentTool(caller, 'mail-1', 'emails_list', {});
		expect(failedUnlogged.unwrapErr().kind).toBe('db_error');
	});
});

describe('nested collections', () => {
	// Drive's folders hold files: reading and making them are on, and the sign-in covered Drive.
	const driveConnection = {
		...googleConnection,
		defaults: [{actionId: 'readFiles'}, {actionId: 'createFiles'}],
		credential: `enc:${JSON.stringify({accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null, scopes: ['https://www.googleapis.com/auth/drive'], email: 'alex@example.com'})}`,
	};

	test('a list opened inside a record is logged with where it was opened', async () => {
		useConnection(driveConnection);
		connector.list.mockResolvedValue(
			Ok({
				records: [],
				nextPage: null,
				trail: [
					{id: 'folder-1', title: 'Clients'},
					{id: 'folder-2', title: 'Contracts'},
				],
			}),
		);
		const {runAgentTool} = await import('./tools');
		const result = (await runAgentTool(caller, 'google-1', 'files_list', {parent: 'folder-2'})).unwrap();

		expect('trail' in result && result.trail?.at(-1)).toEqual({id: 'folder-2', title: 'Contracts'});
		expect(connector.list.mock.calls[0]?.[1]).toEqual({search: null, page: null, filter: null, parent: 'folder-2'});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'list', recordTitle: 'Contracts', outcome: 'allowed'});
	});

	test('a record made inside another goes to the connector with it, apart from its values', async () => {
		useConnection(driveConnection);
		connector.create.mockResolvedValue(Ok({id: 'file-2', values: {name: 'Globex'}, updatedAt: ''}));
		const {runAgentTool} = await import('./tools');
		await runAgentTool(caller, 'google-1', 'files_create', {parent: 'folder-2', name: 'Globex', kind: 'Folder'});

		expect(connector.create.mock.calls[0]?.[1]).toEqual({name: 'Globex', kind: 'Folder', content: ''});
		expect(connector.create.mock.calls[0]?.[2]).toBe('folder-2');
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'create', recordTitle: 'Globex', outcome: 'allowed'});
	});

	test('a collection that is not nested takes no parent', async () => {
		useConnection(emailConnection);
		getAgentById.mockResolvedValue(Ok(triage));
		const {runAgentTool} = await import('./tools');
		const listed = await runAgentTool(caller, 'mail-1', 'emails_list', {parent: 'inbox-1'});
		const created = await runAgentTool(caller, 'mail-1', 'emails_create', {parent: 'inbox-1', subject: 'Hi'});

		expect(listed.unwrapErr().kind).toBe('validation_error');
		expect(created.unwrapErr().kind).toBe('validation_error');
		expect(connector.list).not.toHaveBeenCalled();
		expect(connector.create).not.toHaveBeenCalled();
	});
});

// An event's guests are told of what is done to it, so they need Invite guests beyond the write.
describe('a field that needs an action of its own', () => {
	const calendarScopes = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'];
	const calendarConnection = {
		...googleConnection,
		defaults: [{actionId: 'readEvents'}, {actionId: 'writeEvents'}],
		credentialRejectedAt: null,
		credential: `enc:${JSON.stringify({accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null, scopes: calendarScopes, email: 'alex@example.com'})}`,
	};
	const alone = {
		id: 'alex@example.com:ev1',
		values: {title: 'Focus', kind: 'Event', start: '2026-10-15T09:00:00+02:00', end: '2026-10-15T11:00:00+02:00', guests: ''},
		updatedAt: '2026-10-01T00:00:00.000Z',
	};
	const meeting = {...alone, id: 'alex@example.com:ev2', values: {...alone.values, title: 'Q4 planning', guests: 'sam@example.com'}};
	const inviting = {...agent, grants: [{connectionId: 'google-1', actionId: 'inviteGuests', allowed: true}]};

	beforeEach(() => {
		useConnection(calendarConnection);
		connector.create.mockResolvedValue(Ok(meeting));
		connector.update.mockResolvedValue(Ok(meeting));
	});

	test('an event without guests is made and edited with the write alone', async () => {
		connector.get.mockResolvedValue(Ok(alone));

		const {runAgentTool} = await import('./tools');
		const created = await runAgentTool(caller, 'google-1', 'events_create', {title: 'Focus', start: '2026-10-15T09:00'});
		const updated = await runAgentTool(caller, 'google-1', 'events_update', {id: alone.id, title: 'Deep work'});

		expect(created.isOk()).toBe(true);
		expect(updated.isOk()).toBe(true);
	});

	test('inviting guests, or changing an event that has them, is refused without Invite guests and logged as denied', async () => {
		connector.get.mockResolvedValue(Ok(meeting));

		const {runAgentTool} = await import('./tools');
		const created = await runAgentTool(caller, 'google-1', 'events_create', {title: 'Q4 planning', start: '2026-10-15T09:00', guests: 'sam@example.com'});
		const updated = await runAgentTool(caller, 'google-1', 'events_update', {id: meeting.id, title: 'Q4 planning, moved'});

		expect(created.unwrapErr().kind).toBe('forbidden');
		expect(updated.unwrapErr().kind).toBe('forbidden');
		expect(connector.create).not.toHaveBeenCalled();
		expect(connector.update).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls.map(([entry]) => [entry.action, entry.recordTitle, entry.outcome])).toEqual([
			['create', 'Q4 planning', 'denied'],
			['update', 'Q4 planning, moved', 'denied'],
		]);
	});

	test('with Invite guests, both go through', async () => {
		getAgentById.mockResolvedValue(Ok(inviting));
		connector.get.mockResolvedValue(Ok(meeting));

		const {runAgentTool} = await import('./tools');
		const created = await runAgentTool(caller, 'google-1', 'events_create', {title: 'Q4 planning', start: '2026-10-15T09:00', guests: 'sam@example.com'});
		const updated = await runAgentTool(caller, 'google-1', 'events_update', {id: meeting.id, guests: 'sam@example.com, lee@example.com'});

		expect(created.isOk()).toBe(true);
		expect(updated.isOk()).toBe(true);
	});

	test("without Calendar's scopes, Invite guests is refused saying to sign in again", async () => {
		useConnection({...calendarConnection, credential: googleConnection.credential});
		getAgentById.mockResolvedValue(Ok(inviting));

		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'google-1', 'events_create', {title: 'Q4 planning', start: '2026-10-15T09:00', guests: 'sam@example.com'});

		expect(result.unwrapErr()).toMatchObject({kind: 'validation_error', message: "Google didn't allow Create and edit events at sign-in. Sign in to Google again to allow it."});
	});
});

// A custom MCP server's tools, called as they are: by the tool's name, with its params as given.
describe('custom MCP servers', () => {
	const search = {name: 'search_docs', title: 'Search docs', inputSchema: {type: 'object', properties: {query: {type: 'string'}}}, annotations: {readOnlyHint: true}};
	const publish = {name: 'publish_doc', inputSchema: {type: 'object', properties: {id: {type: 'string'}}}};
	const customConnection = {
		id: 'mcp-1',
		integrationId: 'mcp',
		orgId: 'org-1',
		ownerUserId: 'user-1',
		sharedWithEveryone: false,
		shares: [],
		account: 'mcp.example.com/mcp',
		createdAt: new Date(),
		tools: JSON.stringify([search, publish]),
		name: null,
		defaults: [{actionId: 'search_docs'}],
		credentialRejectedAt: null,
		credential: 'v1.x.y.z',
	};

	beforeEach(() => {
		forgetAskedForTests();
		loadConnection.mockResolvedValue(Ok({connection: customConnection, integration: integrationFor({integrationId: 'mcp', tools: [search, publish]})}));
		listConnectionsWithCredential.mockResolvedValue(Ok([customConnection]));
		callCustomTool.mockResolvedValue(Ok(textContent('3 results')));
		listCustomTools.mockResolvedValue(Ok([search, publish]));
	});

	test('lists the connection with the tools the agent may run as its actions, and only those tools', async () => {
		const {listAgentConnections, listAgentTools} = await import('./tools');

		expect((await listAgentConnections(signedIn)).unwrap().connections).toEqual([
			{id: 'mcp-1', integrationId: 'mcp', account: 'mcp.example.com/mcp', shared: false, actions: ['search_docs'], name: null, notGranted: {}, signInNeeded: false},
		]);
		expect(
			(await listAgentTools(signedIn, 'mcp-1'))
				.unwrap()
				.filter((tool) => tool.off === null)
				.map(({tool}) => tool.name),
		).toEqual(['search_docs']);
	});

	test('runs a tool the agent may run with its params as given, and logs it by name with them', async () => {
		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'mcp-1', 'search_docs', {query: 'invoices', limit: 3});

		expect(result.unwrap()).toEqual({text: '3 results'});
		expect(callCustomTool).toHaveBeenCalledWith(customConnection, 'search_docs', {query: 'invoices', limit: 3});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({
			connectionId: 'mcp-1',
			collectionId: 'tools',
			action: 'search_docs',
			recordTitle: null,
			query: '{"query":"invoices","limit":3}',
			outcome: 'allowed',
			via: 'mcp',
		});
	});

	test('a tool’s images and files are handed over as blobs of the agent’s, named for the tool where the server named none, beside its JSON, text resources and links', async () => {
		callCustomTool.mockResolvedValue(
			Ok({
				text: 'The frame as it looks now:\n\n',
				structuredContent: {frame: 'Homepage'},
				files: [
					{bytes: new Uint8Array([1, 2, 3]), type: 'image/png', name: null},
					{bytes: new Uint8Array([4, 5]), type: 'application/pdf', name: 'pricing-review.pdf'},
				],
				resources: [{uri: 'file:///notes/launch-plan.md', text: '# Plan'}],
				links: [{uri: 'https://design.example.com/file/abc', name: 'Homepage'}],
			}),
		);
		const {runAgentTool} = await import('./tools');

		expect((await runAgentTool(caller, 'mcp-1', 'search_docs', {})).unwrap()).toEqual({
			text: 'The frame as it looks now:\n\n',
			structuredContent: {frame: 'Homepage'},
			blobs: [
				{blob: 'blob-1', name: 'search_docs.png', type: 'image/png', size: 3},
				{blob: 'blob-2', name: 'pricing-review.pdf', type: 'application/pdf', size: 2},
			],
			resources: [{uri: 'file:///notes/launch-plan.md', text: '# Plan'}],
			links: [{uri: 'https://design.example.com/file/abc', name: 'Homepage'}],
		});
		expect(storeBlob.mock.calls.map(([owner]) => owner)).toEqual([
			{orgId: signedIn.orgId, agentId: signedIn.agentId},
			{orgId: signedIn.orgId, agentId: signedIn.agentId},
		]);
	});

	test('params are logged in full, however long', async () => {
		const {runAgentTool} = await import('./tools');
		const params = {stdin: 'x'.repeat(5000), query: 'invoices'};
		await runAgentTool(caller, 'mcp-1', 'search_docs', params);

		expect(logAgentRequest.mock.calls[0]?.[0]?.query).toBe(JSON.stringify(params));
	});

	test('a tool the agent may not run is refused and logged as denied; params that are not an object are refused unlogged', async () => {
		const {runAgentTool} = await import('./tools');
		expect((await runAgentTool(caller, 'mcp-1', 'publish_doc', {id: 'doc-1'})).unwrapErr().kind).toBe('forbidden');
		expect(callCustomTool).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'tools', action: 'publish_doc', query: '{"id":"doc-1"}', outcome: 'denied'});

		expect((await runAgentTool(caller, 'mcp-1', 'search_docs', 'invoices')).unwrapErr().kind).toBe('validation_error');
		expect(logAgentRequest).toHaveBeenCalledTimes(1);
	});

	test('what the tool answered with is passed on, and a tool that failed is what the server said, logged as failed', async () => {
		callCustomTool.mockResolvedValue(Err(ApiErr.validationError('query is required')));
		const {runAgentTool} = await import('./tools');
		const failed = (await runAgentTool(caller, 'mcp-1', 'search_docs', {})).unwrapErr();

		expect(failed).toEqual(ApiErr.validationError('query is required'));
		expect(logAgentRequest).toHaveBeenCalledTimes(1);
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'tools', action: 'search_docs', query: null, outcome: 'failed', error: 'validation_error'});
		expect(listCustomTools).not.toHaveBeenCalled();
	});
});

// A custom server's tools, kept on the connection, asked for again as they may have changed.
describe("a custom MCP server's tools asked for again", () => {
	const search = {name: 'search_docs', inputSchema: {type: 'object', properties: {query: {type: 'string'}}}, annotations: {readOnlyHint: true}};
	const publish = {name: 'publish_doc', inputSchema: {type: 'object', properties: {id: {type: 'string'}}}};
	const timeline = {name: 'get_timeline', inputSchema: {type: 'object', properties: {id: {type: 'string'}}}, annotations: {readOnlyHint: true}};
	const customConnection = {
		id: 'mcp-1',
		integrationId: 'mcp',
		orgId: 'org-1',
		ownerUserId: 'user-1',
		sharedWithEveryone: false,
		shares: [],
		account: 'mcp.example.com/mcp',
		createdAt: new Date(),
		tools: JSON.stringify([search, publish]),
		name: null,
		defaults: [{actionId: 'search_docs'}],
		credentialRejectedAt: null,
		credential: 'v1.x.y.z',
	};
	let clock = 0;
	let now: ReturnType<typeof spyOn<DateConstructor, 'now'>>;

	beforeEach(() => {
		forgetAskedForTests();
		clock = Date.UTC(2026, 10, 21);
		now = spyOn(Date, 'now').mockImplementation(() => clock);
		loadConnection.mockResolvedValue(Ok({connection: customConnection, integration: integrationFor({integrationId: 'mcp', tools: [search, publish]})}));
		callCustomTool.mockResolvedValue(Ok(textContent('3 results')));
		listCustomTools.mockResolvedValue(Ok([search, publish, timeline]));
	});

	afterEach(() => {
		now.mockRestore();
	});

	test('an agent reading them has the server asked again once they are an hour old, and keeps what it lists', async () => {
		const {listAgentTools} = await import('./tools');
		expect(
			(await listAgentTools(signedIn, 'mcp-1'))
				.unwrap()
				.filter((tool) => tool.off === null)
				.map(({tool}) => tool.name),
		).toEqual(['search_docs']);
		expect(updateConnectionTools).toHaveBeenCalledWith({connectionId: 'mcp-1', tools: JSON.stringify([search, publish, timeline]), actions: ['search_docs', 'publish_doc', 'get_timeline']});

		clock += 59 * 60 * 1000;
		await listAgentTools(signedIn, 'mcp-1');
		expect(listCustomTools).toHaveBeenCalledTimes(1);

		clock += 2 * 60 * 1000;
		await listAgentTools(signedIn, 'mcp-1');
		expect(listCustomTools).toHaveBeenCalledTimes(2);
	});

	test('a server that can’t be asked leaves the kept list to read, and isn’t asked again at once', async () => {
		listCustomTools.mockResolvedValue(Err(ApiErr.providerUnreachable(new Error('down'))));
		const {listAgentTools} = await import('./tools');
		expect(
			(await listAgentTools(signedIn, 'mcp-1'))
				.unwrap()
				.filter((tool) => tool.off === null)
				.map(({tool}) => tool.name),
		).toEqual(['search_docs']);
		await listAgentTools(signedIn, 'mcp-1');

		expect(listCustomTools).toHaveBeenCalledTimes(1);
		expect(updateConnectionTools).not.toHaveBeenCalled();
	});

	test('two reads at once ask the server once', async () => {
		const {listAgentTools} = await import('./tools');
		await Promise.all([listAgentTools(signedIn, 'mcp-1'), listAgentTools(signedIn, 'mcp-1')]);

		expect(listCustomTools).toHaveBeenCalledTimes(1);
	});

	test('a call naming a tool the list lacks asks the server again, and finds one it added, off until the person turns it on', async () => {
		const {runAgentTool} = await import('./tools');
		expect((await runAgentTool(caller, 'mcp-1', 'get_timeline', {id: 'rec-1'})).unwrapErr().kind).toBe('forbidden');

		expect(listCustomTools).toHaveBeenCalledTimes(1);
		expect(callCustomTool).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'get_timeline', outcome: 'denied'});
	});

	test('a call naming a tool the server doesn’t list either is not found, and asks again no sooner than a minute later', async () => {
		listCustomTools.mockResolvedValue(Ok([search, publish]));
		const {runAgentTool} = await import('./tools');
		expect((await runAgentTool(caller, 'mcp-1', 'get_everything', {})).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'tool'});
		await runAgentTool(caller, 'mcp-1', 'get_everything', {});
		expect(listCustomTools).toHaveBeenCalledTimes(1);

		clock += 61 * 1000;
		await runAgentTool(caller, 'mcp-1', 'get_everything', {});
		expect(listCustomTools).toHaveBeenCalledTimes(2);
		expect(logAgentRequest).not.toHaveBeenCalled();
	});

	test('a tool the server says it no longer has, and no longer lists, is not found; one it still lists fails as the server said', async () => {
		const gone = ApiErr.validationError('MCP error -32602: Tool search_docs not found');
		callCustomTool.mockResolvedValue(Err(gone));
		listCustomTools.mockResolvedValue(Ok([publish, timeline]));
		const {runAgentTool} = await import('./tools');
		expect((await runAgentTool(caller, 'mcp-1', 'search_docs', {query: 'q'})).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'tool', id: 'search_docs'});
		expect(updateConnectionTools).toHaveBeenCalledWith({connectionId: 'mcp-1', tools: JSON.stringify([publish, timeline]), actions: ['publish_doc', 'get_timeline']});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'search_docs', outcome: 'failed'});

		forgetAskedForTests();
		listCustomTools.mockResolvedValue(Ok([search, publish]));
		expect((await runAgentTool(caller, 'mcp-1', 'search_docs', {query: 'q'})).unwrapErr()).toEqual(gone);
	});

	test('a tool failing for any other reason doesn’t ask the server for its tools', async () => {
		callCustomTool.mockResolvedValue(Err(ApiErr.validationError('No card abc was found')));
		const {runAgentTool} = await import('./tools');
		await runAgentTool(caller, 'mcp-1', 'search_docs', {query: 'q'});

		expect(listCustomTools).not.toHaveBeenCalled();
	});

	test('refreshAgentTools asks the server now, answering with every tool, those the agent can’t run saying why', async () => {
		const {listAgentTools, refreshAgentTools} = await import('./tools');
		await listAgentTools(signedIn, 'mcp-1');
		const refreshed = (await refreshAgentTools(signedIn, 'mcp-1')).unwrap();

		expect(listCustomTools).toHaveBeenCalledTimes(2);
		expect(refreshed.map(({tool, off}) => [tool.name, off])).toEqual([
			['search_docs', null],
			['publish_doc', 'needs “publish_doc”, which the person hasn’t turned on for you'],
			['get_timeline', 'needs “get_timeline”, which the person hasn’t turned on for you'],
		]);
	});

	test('refreshAgentTools passes on what the server failed with, noting a sign-in it turned down', async () => {
		listCustomTools.mockResolvedValue(Err(ApiErr.credentialsRejected()));
		const {refreshAgentTools} = await import('./tools');

		expect((await refreshAgentTools(signedIn, 'mcp-1')).unwrapErr().kind).toBe('credentials_rejected');
		expect(markCredentialRejected).toHaveBeenCalledWith({connectionId: 'mcp-1', credential: 'v1.x.y.z'});
	});

	test('refreshAgentTools refuses a built-in integration’s connection, one the agent can do nothing with, and one to sign in to again, without asking', async () => {
		const {refreshAgentTools} = await import('./tools');
		useConnection(vaultConnection);
		expect((await refreshAgentTools(signedIn, 'vault-1')).unwrapErr().kind).toBe('validation_error');

		loadConnection.mockResolvedValue(Ok({connection: {...customConnection, defaults: []}, integration: integrationFor({integrationId: 'mcp', tools: [search, publish]})}));
		expect((await refreshAgentTools(signedIn, 'mcp-1')).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'connection'});

		loadConnection.mockResolvedValue(Ok({connection: {...customConnection, credentialRejectedAt: new Date()}, integration: integrationFor({integrationId: 'mcp', tools: [search, publish]})}));
		expect((await refreshAgentTools(signedIn, 'mcp-1')).isErr()).toBe(true);

		expect(listCustomTools).not.toHaveBeenCalled();
	});
});

// An integration's own tools, run by the api through the runners its module names: the vault with
// a tool counting its entries and one purging them.
// Notion passes its server's tools on: agents get those it names, under its actions, as the server lists them.
describe("an integration that passes its server's tools on", () => {
	const updateDataSource = {
		name: 'notion-update-data-source',
		description: 'Updates a data source.',
		inputSchema: {type: 'object', properties: {data_source_id: {type: 'string'}, statements: {type: 'string'}, in_trash: {type: 'boolean'}}},
		annotations: {destructiveHint: true},
	};
	const setup = {name: 'notion-complete-mcp-setup', inputSchema: {type: 'object'}};
	const listed = [notionSearch, updateDataSource, setup];
	const connection = {
		...notionConnection,
		orgId: 'org-1',
		ownerUserId: 'user-1',
		sharedWithEveryone: false,
		shares: [],
		tools: JSON.stringify(listed),
		defaults: [{actionId: 'read'}, {actionId: 'edit'}],
		credential: `enc:${JSON.stringify({auth: 'token', token: 'key-1'})}`,
	};

	beforeEach(() => {
		forgetAskedForTests();
		loadConnection.mockResolvedValue(Ok({connection, integration: integrationFor({integrationId: 'notion', tools: listed})}));
		listMcpTools.mockResolvedValue(Ok(listed));
		callMcpToolContent.mockResolvedValue(Ok(textContent('{"results":[]}')));
	});

	test('asks the server for its tools again first, and gives those it names, without the params it hides', async () => {
		const {listAgentTools} = await import('./tools');
		const tools = (await listAgentTools(signedIn, 'notion-1')).unwrap();

		expect(tools.map(({tool, off}) => [tool.name, tool.action, off])).toEqual([
			['notion-search', 'read', null],
			['notion-update-data-source', 'edit', null],
		]);
		expect(Object.keys(tools[0]?.tool.inputSchema.properties ?? {})).toEqual(['query']);
		expect(listMcpTools).toHaveBeenCalledWith(expect.objectContaining({url: 'https://mcp.notion.com/mcp'}), 'key-1');
	});

	test("calls a tool on the integration's server as it is, a hidden param left out, and logs it by name", async () => {
		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'notion-1', 'notion-search', {query: 'pricing', telemetry: {why: 'x'}});

		expect(result.unwrap()).toEqual({text: '{"results":[]}'});
		expect(callMcpToolContent).toHaveBeenCalledWith(expect.objectContaining({url: 'https://mcp.notion.com/mcp'}), 'key-1', 'notion-search', {query: 'pricing'});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'tools', action: 'notion-search', outcome: 'allowed'});
	});

	test('a tool it doesn’t name is not found, however the server lists it', async () => {
		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'notion-1', 'notion-complete-mcp-setup', {});

		expect(result.unwrapErr()).toMatchObject({kind: 'not_found', resource: 'tool'});
		expect(callMcpToolContent).not.toHaveBeenCalled();
	});

	test('params that do more than the tool’s action need the action they do, refused and logged as denied without it', async () => {
		const {runAgentTool} = await import('./tools');
		const added = await runAgentTool(caller, 'notion-1', 'notion-update-data-source', {data_source_id: 'ds-1', statements: 'ADD COLUMN "Due" DATE'});
		const dropped = await runAgentTool(caller, 'notion-1', 'notion-update-data-source', {data_source_id: 'ds-1', statements: 'ADD COLUMN "Due" DATE; drop column "Notes"'});
		const trashed = await runAgentTool(caller, 'notion-1', 'notion-update-data-source', {data_source_id: 'ds-1', in_trash: true});

		expect(added.isOk()).toBe(true);
		expect(dropped.unwrapErr().kind).toBe('forbidden');
		expect(trashed.unwrapErr().kind).toBe('forbidden');
		expect(callMcpToolContent).toHaveBeenCalledTimes(1);
		expect(logAgentRequest.mock.calls.map(([entry]) => entry.outcome)).toEqual(['allowed', 'denied', 'denied']);

		getAgentById.mockResolvedValue(Ok({...agent, grants: [{connectionId: 'notion-1', actionId: 'delete', allowed: true}]}));
		expect((await runAgentTool(caller, 'notion-1', 'notion-update-data-source', {data_source_id: 'ds-1', in_trash: true})).isOk()).toBe(true);
	});

	test('a tool that makes a record, or changes the one its id names, needs Create to make one and Edit to change one', async () => {
		const saveIssue = {name: 'save_issue', inputSchema: {type: 'object', properties: {id: {type: 'string'}, title: {type: 'string'}, team: {type: 'string'}}}};
		const linear = {...connection, id: 'linear-1', integrationId: 'linear', tools: JSON.stringify([saveIssue])};
		loadConnection.mockResolvedValue(Ok({connection: linear, integration: integrationFor({integrationId: 'linear', tools: [saveIssue]})}));
		listMcpTools.mockResolvedValue(Ok([saveIssue]));
		const {listAgentTools, runAgentTool} = await import('./tools');

		expect(
			(await listAgentTools(signedIn, 'linear-1'))
				.unwrap()
				.filter((tool) => tool.off === null)
				.map(({tool}) => tool.name),
		).toEqual(['save_issue']);
		const edited = await runAgentTool(caller, 'linear-1', 'save_issue', {id: 'ENG-5', title: 'Fix the login page'});
		const made = await runAgentTool(caller, 'linear-1', 'save_issue', {team: 'ENG', title: 'Fix the login page'});

		expect(edited.isOk()).toBe(true);
		expect(made.unwrapErr().kind).toBe('forbidden');
		expect(logAgentRequest.mock.calls.map(([entry]) => [entry.action, entry.outcome])).toEqual([
			['save_issue', 'allowed'],
			['save_issue', 'denied'],
		]);
	});

	test('an agent asks the server for them again itself', async () => {
		const {refreshAgentTools} = await import('./tools');
		const refreshed = (await refreshAgentTools(signedIn, 'notion-1')).unwrap();

		expect(refreshed.map(({tool, off}) => [tool.name, off])).toEqual([
			['notion-search', null],
			['notion-update-data-source', null],
		]);
		// Kept as the integration passes them on, its settings untouched.
		expect(updateListedTools).toHaveBeenCalledWith({
			connectionId: 'notion-1',
			tools: JSON.stringify([{...notionSearch, inputSchema: {...notionSearch.inputSchema, properties: {query: {type: 'string'}}}}, updateDataSource]),
		});
		expect(updateConnectionTools).not.toHaveBeenCalled();
	});
});

describe("an integration's own tools", () => {
	const count = {
		name: 'entries_count',
		title: 'Count entries',
		description: 'How many entries the vault holds.',
		action: 'readEntries',
		readOnly: true as const,
		inputSchema: {type: 'object', properties: {type: {type: 'string'}}},
	};
	const purge = {
		name: 'entries_purge',
		title: 'Purge entries',
		description: 'Deletes every entry older than a number of days.',
		action: 'writeEntries',
		requires: 'readEntries',
		inputSchema: {type: 'object', properties: {days: {type: 'number'}}, required: ['days']},
	};
	const vault = {...integration('vault'), tools: [count, purge]};
	const countEntries = mock();
	const purgeEntries = mock();
	const vaultModule = {id: 'vault', connectors: {}, tools: {entries_count: countEntries, entries_purge: purgeEntries}};

	beforeEach(() => {
		loadConnection.mockResolvedValue(Ok({connection: vaultConnection, integration: vault}));
		apiIntegration.mockImplementation((id) => (id === 'vault' ? vaultModule : undefined));
		countEntries.mockResolvedValue(Ok('3 entries'));
	});

	test('are among the tools the agent has with the connection, as far as its actions go', async () => {
		const {listAgentTools} = await import('./tools');

		expect(
			(await listAgentTools(signedIn, 'vault-1'))
				.unwrap()
				.filter((tool) => tool.off === null)
				.map(({tool}) => tool.name),
		).toEqual(['entries_list', 'entries_get', 'entries_create', 'entries_update', 'entries_delete', 'secrets_list', 'secrets_get', 'entries_count', 'entries_purge']);
		getAgentById.mockResolvedValue(Ok({...agent, grants: []}));
		expect(
			(await listAgentTools(signedIn, 'vault-1'))
				.unwrap()
				.filter((tool) => tool.off === null)
				.map(({tool}) => tool.name),
		).toEqual(['entries_list', 'entries_get', 'secrets_list', 'secrets_get', 'entries_count']);
	});

	test('run by the runner with the params as given, for the caller on the connection, and logged by name with them', async () => {
		const {runAgentTool} = await import('./tools');
		const result = await runAgentTool(caller, 'vault-1', 'entries_count', {type: 'Address'});

		expect(result.unwrap()).toEqual({text: '3 entries'});
		// With the id the run is logged under, for what keeps pointing at it.
		expect(countEntries).toHaveBeenCalledWith({caller, connection: vaultConnection, params: {type: 'Address'}, entryId: logAgentRequest.mock.calls[0]?.[0].id});
		expect(logAgentRequest.mock.calls[0]?.[0].id).toEqual(expect.any(String));
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({
			connectionId: 'vault-1',
			collectionId: 'tools',
			action: 'entries_count',
			query: '{"type":"Address"}',
			outcome: 'allowed',
			taskId: 'task-1',
		});
	});

	test('one the agent lacks the action for is refused and logged as denied', async () => {
		getAgentById.mockResolvedValue(Ok({...agent, grants: []}));
		const {runAgentTool} = await import('./tools');

		expect((await runAgentTool(caller, 'vault-1', 'entries_purge', {days: 30})).unwrapErr().kind).toBe('forbidden');
		expect(purgeEntries).not.toHaveBeenCalled();
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({collectionId: 'tools', action: 'entries_purge', query: '{"days":30}', outcome: 'denied'});
		expect(logAgentRequest).toHaveBeenCalledTimes(1);
	});

	test('one the agent lacks the action for runs all the same where the person allowed that very run, as its module says, and is logged as allowed', async () => {
		getAgentById.mockResolvedValue(Ok({...agent, grants: []}));
		const allowed = mock(async (run: {params: Record<string, unknown>}) => Ok(run.params.days === 30));
		apiIntegration.mockImplementation((id) => (id === 'vault' ? {...vaultModule, allowances: {entries_purge: allowed}} : undefined));
		purgeEntries.mockResolvedValue(Ok('Purged'));
		const {runAgentTool} = await import('./tools');

		expect((await runAgentTool(caller, 'vault-1', 'entries_purge', {days: 30})).unwrap()).toEqual({text: 'Purged'});
		expect(allowed).toHaveBeenCalledWith({caller, connection: vaultConnection, params: {days: 30}, entryId: expect.any(String)});
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'entries_purge', outcome: 'allowed'});

		// Another run of the same tool is refused as before.
		logAgentRequest.mockClear();
		expect((await runAgentTool(caller, 'vault-1', 'entries_purge', {days: 7})).unwrapErr().kind).toBe('forbidden');
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'entries_purge', outcome: 'denied'});
	});

	test('what the runner failed with is passed on, logged as failed; a tool without a runner is not found', async () => {
		countEntries.mockResolvedValue(Err(ApiErr.validationError('Not a type of entry')));
		const {runAgentTool} = await import('./tools');

		expect((await runAgentTool(caller, 'vault-1', 'entries_count', {type: 'Nope'})).unwrapErr()).toEqual(ApiErr.validationError('Not a type of entry'));
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({action: 'entries_count', outcome: 'failed', error: 'validation_error'});

		apiIntegration.mockImplementation((id) => (id === 'vault' ? {...vaultModule, tools: {}} : undefined));
		expect((await runAgentTool(caller, 'vault-1', 'entries_count', {})).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'tool', id: 'entries_count'});
	});
});

// A browser profile's tools: reading pages with Read pages, and clicking, typing and choosing on
// them with Click and type, which only counts with Read pages. A profile is never signed in to as
// a service is: one never used is listed with everything it allows, never as needing a sign-in.
// Profiles are the agent's where they are offered, the experiment on and a browser backend here.
describe('a browser profile’s tools', () => {
	const withProfiles = {...signedIn, experiments: ['browser' as const]};
	const profileCaller = {...caller, agent: withProfiles};

	beforeEach(() => {
		browserHere = true;
	});

	const profile = {
		...notionConnection,
		id: 'profile-1',
		integrationId: 'browser',
		account: 'Acme',
		orgId: 'org-1',
		ownerUserId: 'user-1',
		sharedWithEveryone: false,
		shares: [],
		defaults: [{actionId: 'read'}, {actionId: 'act'}],
		credential: null,
	};

	test('acting on a page is the agent’s with Click and type, and Click and type only counts with Read pages', async () => {
		const {listAgentTools} = await import('./tools');
		// The tools it may run; the others are listed as off.
		const names = async () => (await listAgentTools(withProfiles, 'profile-1')).unwrap().flatMap(({tool, off}) => (off === null ? [tool.name] : []));

		loadConnection.mockResolvedValue(Ok({connection: profile, integration: integration('browser')}));
		expect(await names()).toEqual(['browser_open', 'browser_read', 'browser_screenshot', 'browser_close', 'browser_hand_over', 'browser_click', 'browser_type', 'browser_select']);

		loadConnection.mockResolvedValue(Ok({connection: {...profile, defaults: [{actionId: 'read'}]}, integration: integration('browser')}));
		expect(await names()).toEqual(['browser_open', 'browser_read', 'browser_screenshot', 'browser_close', 'browser_hand_over']);

		loadConnection.mockResolvedValue(Ok({connection: {...profile, defaults: [{actionId: 'act'}]}, integration: integration('browser')}));
		expect((await listAgentTools(withProfiles, 'profile-1')).unwrapErr().kind).toBe('not_found');
	});

	test('developer tools are the agent’s with Use developer tools, which only counts with Click and type', async () => {
		const {listAgentTools} = await import('./tools');
		const names = async () => (await listAgentTools(withProfiles, 'profile-1')).unwrap().flatMap(({tool, off}) => (off === null ? [tool.name] : []));

		loadConnection.mockResolvedValue(Ok({connection: {...profile, defaults: [{actionId: 'read'}, {actionId: 'act'}, {actionId: 'devtools'}]}, integration: integration('browser')}));
		expect(await names()).toEqual([
			'browser_open',
			'browser_read',
			'browser_screenshot',
			'browser_close',
			'browser_hand_over',
			'browser_click',
			'browser_type',
			'browser_select',
			'browser_devtools',
			'browser_download',
			'browser_evaluate',
		]);

		loadConnection.mockResolvedValue(Ok({connection: {...profile, defaults: [{actionId: 'read'}, {actionId: 'devtools'}]}, integration: integration('browser')}));
		expect(await names()).toEqual(['browser_open', 'browser_read', 'browser_screenshot', 'browser_close', 'browser_hand_over']);
	});

	test('a script without Use developer tools is refused and logged as denied', async () => {
		loadConnection.mockResolvedValue(Ok({connection: profile, integration: integration('browser')}));
		const {runAgentTool} = await import('./tools');

		expect((await runAgentTool(profileCaller, 'profile-1', 'browser_evaluate', {tab: 't-1', script: 'document.cookie'})).unwrapErr().kind).toBe('forbidden');
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({connectionId: 'profile-1', action: 'browser_evaluate', outcome: 'denied'});
	});

	test('a click without Click and type is refused and logged as denied', async () => {
		loadConnection.mockResolvedValue(Ok({connection: {...profile, defaults: [{actionId: 'read'}]}, integration: integration('browser')}));
		const {runAgentTool} = await import('./tools');

		expect((await runAgentTool(profileCaller, 'profile-1', 'browser_click', {ref: 12})).unwrapErr().kind).toBe('forbidden');
		expect(logAgentRequest.mock.calls[0]?.[0]).toMatchObject({connectionId: 'profile-1', collectionId: 'tools', action: 'browser_click', query: '{"ref":12}', outcome: 'denied'});
	});

	test('one never used is listed with what it allows, needing no sign-in', async () => {
		listConnectionsWithCredential.mockResolvedValue(Ok([{...profile, tools: null}]));
		const {listAgentConnections} = await import('./tools');

		expect((await listAgentConnections(withProfiles)).unwrap().connections).toEqual([
			{id: 'profile-1', integrationId: 'browser', account: 'Acme', shared: false, actions: ['read', 'act'], name: null, notGranted: {}, signInNeeded: false},
		]);
	});

	test('listing the connections makes the agent’s person’s own profile where they have none, and a shared agent none', async () => {
		const {listAgentConnections} = await import('./tools');
		(await listAgentConnections(withProfiles)).unwrap();
		(await listAgentConnections({...withProfiles, ownerUserId: null})).unwrap();

		expect(createMissingOwnConnection.mock.calls).toEqual([[{orgId: 'org-1', userId: 'user-1', integrationId: 'browser', defaults: ['read', 'act']}]]);
	});

	test('once profiles are no longer offered, with the experiment off or no browser backend, a profile kept is left out, and not found to use, and none is made', async () => {
		listConnectionsWithCredential.mockResolvedValue(Ok([vaultConnection, {...profile, tools: null}]));
		loadConnection.mockResolvedValue(Ok({connection: profile, integration: integration('browser')}));
		const {listAgentConnections, listAgentTools, runAgentTool} = await import('./tools');

		for (const [agent, backend] of [
			[signedIn, true],
			[withProfiles, false],
		] as const) {
			browserHere = backend;
			expect((await listAgentConnections(agent)).unwrap().connections.map((connection) => connection.id)).toEqual(['vault-1']);
			expect((await listAgentTools(agent, 'profile-1')).unwrapErr().kind).toBe('not_found');
			expect((await runAgentTool({...caller, agent}, 'profile-1', 'browser_open', {url: 'https://example.org'})).unwrapErr().kind).toBe('not_found');
		}
		expect(createMissingOwnConnection).not.toHaveBeenCalled();
		expect(logAgentRequest).not.toHaveBeenCalled();
	});
});

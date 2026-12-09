import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

const listAgents = mock();
const getAgent = mock();
const createAgent = mock();
const updateAgent = mock();
const deleteAgent = mock();
const setAgentGrants = mock();
const renameAgent = mock();
const isUsernameConflict = mock(() => false);

mock.module('@proxy/db/agent', () => ({
	listAgents,
	getAgent,
	createAgent,
	updateAgent,
	deleteAgent,
	renameAgent,
	setAgentGrants,
	shareAgent: mock(async () => Ok(undefined)),
	isUsernameConflict,
}));

mock.module('@proxy/db/organization', () => ({listMemberNames: mock(async () => Ok([]))}));

const getConnectionWithCredential = mock();

const markCredentialRejected = mock(async () => Ok(true));
mock.module('@proxy/db/connection', () => ({markCredentialRejected, getConnectionWithCredential}));

// Readable stand-ins for encryption, so a test can write the credential it means.
mock.module('../utils/secret-crypto', () => ({
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

const owner = {orgId: 'org-1', userId: 'user-1', slug: 'org-1', name: 'Workspace', role: 'owner', onboarded: true, experiments: []};
// Someone else in the organization, who only uses what is shared.
const member = {...owner, userId: 'user-2', role: 'member'};
const requireViewer = mock(async (): Promise<unknown> => Ok(owner));

mock.module('../utils/user-org', () => ({
	requireViewer,
}));

// The agent's tabs in browser profiles, closed as it is deleted, each step noted in order with deleting it.
const steps: string[] = [];
const closeAgentsBrowsers = mock(async (agentId: string): Promise<Result<void, ApiError>> => {
	steps.push(`close ${agentId}'s tabs`);
	return Ok(undefined);
});
mock.module('../native/browser/sessions', () => ({closeAgentsBrowsers}));

const listAgentOAuthGrants = mock();
const deleteOAuthGrant = mock();

mock.module('@proxy/db/oauth', () => ({listAgentOAuthGrants, deleteOAuthGrant}));

// Of the integrations' modules, Google's partial consent alone, read from its credential.
const {unavailableGoogleConnectionActions} = await import('../connections/google/unavailable');

mock.module('../connections/integrations', () => ({
	apiIntegration: (id: string) => (id === 'google' ? {id, connectors: {}, unavailableActions: unavailableGoogleConnectionActions} : undefined),
}));

const agentRow = {
	id: 'agent-1',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	createdById: 'user-1',
	providerId: 'dot',
	name: 'Dots',
	username: 'dots-k7q2',
	createdAt: new Date('2026-10-01T00:00:00Z'),
	lastActiveAt: null,
	revokedAt: null,
	grants: [],
};

function makeRequest(params: Record<string, string> = {}, body: unknown = undefined) {
	return {user: {userId: 'user-1', email: 'alex@example.com'}, params, body} as never;
}

beforeEach(() => {
	mock.clearAllMocks();
	steps.length = 0;
	requireViewer.mockResolvedValue(Ok(owner));
	listAgentOAuthGrants.mockResolvedValue(Ok([]));
	deleteOAuthGrant.mockResolvedValue(Ok(true));
	getAgent.mockResolvedValue(Ok(agentRow));
	createAgent.mockResolvedValue(Ok(agentRow));
	updateAgent.mockResolvedValue(Ok(true));
	renameAgent.mockResolvedValue(Ok(true));
	setAgentGrants.mockResolvedValue(Ok(undefined));
	getConnectionWithCredential.mockResolvedValue(
		Ok({
			id: 'conn-1',
			integrationId: 'email',
			orgId: 'org-1',
			ownerUserId: 'user-1',
			sharedWithEveryone: false,
			shares: [],
			account: 'alex@example.com',
			createdAt: new Date(),
			tools: null,
			name: null,
			defaults: [],
			credentialRejectedAt: null,
			credential: 'enc:{}',
		}),
	);
	isUsernameConflict.mockReturnValue(false);
});

describe('handleCreateAgentRoute', () => {
	test('sends the password once and stores only its hash', async () => {
		const {handleCreateAgentRoute} = await import('./route');
		const result = await handleCreateAgentRoute(makeRequest({}, {providerId: 'dot'}));

		const {password, agent} = result.unwrap();
		expect(password).toMatch(/^[\w]{5}-[\w]{5}-[\w]{5}-[\w]{5}$/);
		expect(agent.id).toBe('agent-1');

		const data = createAgent.mock.calls[0]?.[0];
		expect(data.providerId).toBe('dot');
		expect(data.name).toBe('Dots');
		expect(data.username).toMatch(/^dots-[a-z0-9]{4}$/);
		expect(data.passwordHash).not.toContain(password);
		expect(await Bun.password.verify(password, data.passwordHash)).toBe(true);
	});

	test('tries another username when one is taken', async () => {
		const conflict = Err(ApiErr.dbError(new Error('P2002')));
		createAgent.mockResolvedValueOnce(conflict);
		isUsernameConflict.mockReturnValueOnce(true);

		const {handleCreateAgentRoute} = await import('./route');
		const result = await handleCreateAgentRoute(makeRequest({}, {providerId: 'dot'}));

		expect(result.isOk()).toBe(true);
		expect(createAgent).toHaveBeenCalledTimes(2);
	});

	test('needs a known provider', async () => {
		const {handleCreateAgentRoute} = await import('./route');
		const result = await handleCreateAgentRoute(makeRequest({}, {providerId: 'other'}));

		expect(result.unwrapErr().kind).toBe('parse_error');
	});

	test('stores Claude Duet under its shared Claude login', async () => {
		const {handleCreateAgentRoute} = await import('./route');
		await handleCreateAgentRoute(makeRequest({}, {providerId: 'claude-duet'}));

		expect(createAgent.mock.calls[0]?.[0]).toMatchObject({
			providerId: 'claude',
			name: 'Claude',
		});
	});

	test('names a custom agent as the person did, and any number of them', async () => {
		const {handleCreateAgentRoute} = await import('./route');
		await handleCreateAgentRoute(makeRequest({}, {providerId: 'custom', name: '  Cursor '}));
		await handleCreateAgentRoute(makeRequest({}, {providerId: 'custom', name: 'Zed'}));

		expect(createAgent.mock.calls[0]?.[0]).toMatchObject({providerId: 'custom', name: 'Cursor'});
		expect(createAgent.mock.calls[0]?.[0].username).toMatch(/^cursor-[a-z0-9]{4}$/);
		expect(createAgent.mock.calls[1]?.[0]).toMatchObject({providerId: 'custom', name: 'Zed'});
	});

	test('needs a custom agent named, and names any other after its provider unless the person does', async () => {
		const {handleCreateAgentRoute} = await import('./route');
		const unnamed = await handleCreateAgentRoute(makeRequest({}, {providerId: 'custom', name: ' '}));
		const tooLong = await handleCreateAgentRoute(makeRequest({}, {providerId: 'custom', name: 'x'.repeat(61)}));
		await handleCreateAgentRoute(makeRequest({}, {providerId: 'dot'}));
		await handleCreateAgentRoute(makeRequest({}, {providerId: 'dot', name: 'Travel planner'}));

		expect(unnamed.unwrapErr().kind).toBe('validation_error');
		expect(tooLong.unwrapErr().kind).toBe('validation_error');
		expect(createAgent).toHaveBeenCalledTimes(2);
		expect(createAgent.mock.calls[0]?.[0].name).toBe('Dots');
		expect(createAgent.mock.calls[1]?.[0]).toMatchObject({providerId: 'dot', name: 'Travel planner'});
	});
});

describe('handleRenameAgentRoute', () => {
	test('renames the agent, trimmed', async () => {
		const {handleRenameAgentRoute} = await import('./route');
		const result = await handleRenameAgentRoute(makeRequest({agentId: 'agent-1'}, {name: ' Travel planner '}));

		expect(renameAgent).toHaveBeenCalledWith('org-1', 'agent-1', 'Travel planner');
		expect(result.unwrap().name).toBe('Travel planner');
	});

	test('needs a name, and not too long a one', async () => {
		const {handleRenameAgentRoute} = await import('./route');
		const empty = await handleRenameAgentRoute(makeRequest({agentId: 'agent-1'}, {name: ' '}));
		const tooLong = await handleRenameAgentRoute(makeRequest({agentId: 'agent-1'}, {name: 'x'.repeat(61)}));

		expect(empty.unwrapErr().kind).toBe('validation_error');
		expect(tooLong.unwrapErr().kind).toBe('validation_error');
		expect(renameAgent).not.toHaveBeenCalled();
	});
});

describe('handleResetAgentPasswordRoute', () => {
	test('stores the hash of a new password and sends the password', async () => {
		const {handleResetAgentPasswordRoute} = await import('./route');
		const {password} = (await handleResetAgentPasswordRoute(makeRequest({agentId: 'agent-1'}))).unwrap();

		const [orgId, agentId, data] = updateAgent.mock.calls[0] ?? [];
		expect([orgId, agentId]).toEqual(['org-1', 'agent-1']);
		expect(await Bun.password.verify(password, data.passwordHash)).toBe(true);
	});

	test('an unknown agent is not found', async () => {
		updateAgent.mockResolvedValue(Ok(false));

		const {handleResetAgentPasswordRoute} = await import('./route');
		const result = await handleResetAgentPasswordRoute(makeRequest({agentId: 'other'}));

		expect(result.unwrapErr().kind).toBe('not_found');
	});
});

describe('handleSetAgentRevokedRoute', () => {
	test('revokes and restores', async () => {
		const {handleSetAgentRevokedRoute} = await import('./route');
		await handleSetAgentRevokedRoute(makeRequest({agentId: 'agent-1'}, {revoked: true}));
		await handleSetAgentRevokedRoute(makeRequest({agentId: 'agent-1'}, {revoked: false}));

		expect(updateAgent.mock.calls[0]?.[2].revokedAt).toBeInstanceOf(Date);
		expect(updateAgent.mock.calls[1]?.[2]).toEqual({revokedAt: null});
	});

	test('the organization’s built-in login, which every persona acts through, is neither revoked nor deleted, nor given a password to sign in with', async () => {
		const {handleDeleteAgentRoute, handleResetAgentPasswordRoute, handleSetAgentRevokedRoute} = await import('./route');
		getAgent.mockResolvedValue(Ok({...agentRow, providerId: 'proxy', ownerUserId: null, createdById: null}));

		expect((await handleSetAgentRevokedRoute(makeRequest({agentId: 'agent-1'}, {revoked: true}))).unwrapErr().kind).toBe('forbidden');
		expect((await handleDeleteAgentRoute(makeRequest({agentId: 'agent-1'}))).unwrapErr().kind).toBe('forbidden');
		expect((await handleResetAgentPasswordRoute(makeRequest({agentId: 'agent-1'}))).unwrapErr().kind).toBe('forbidden');
		expect(updateAgent).not.toHaveBeenCalled();
		expect(deleteAgent).not.toHaveBeenCalled();
		expect(closeAgentsBrowsers).not.toHaveBeenCalled();
	});
});

describe('handleDeleteAgentRoute', () => {
	test('closes the agent’s tabs in browser profiles first, as deleting it deletes their rows, then deletes it', async () => {
		deleteAgent.mockImplementation(async (_orgId: string, agentId: string) => {
			steps.push(`delete ${agentId}`);
			return Ok(true);
		});
		const {handleDeleteAgentRoute} = await import('./route');

		(await handleDeleteAgentRoute(makeRequest({agentId: 'agent-1'}))).unwrap();
		expect(steps).toEqual(["close agent-1's tabs", 'delete agent-1']);
	});

	test('one whose tabs won’t close is not deleted, so none is left running without its row', async () => {
		closeAgentsBrowsers.mockResolvedValueOnce(Err(ApiErr.dbError(new Error('The database blinked'))));
		const {handleDeleteAgentRoute} = await import('./route');

		expect((await handleDeleteAgentRoute(makeRequest({agentId: 'agent-1'}))).isErr()).toBe(true);
		expect(deleteAgent).not.toHaveBeenCalled();
	});
});

describe('handleSetAgentGrantsRoute', () => {
	const params = {agentId: 'agent-1', connectionId: 'conn-1'};

	test("sets the agent's own settings, null returning an action to the default", async () => {
		const {handleSetAgentGrantsRoute} = await import('./route');
		const result = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {read: true, send: null}}));

		expect(setAgentGrants).toHaveBeenCalledWith({agentId: 'agent-1', connectionId: 'conn-1', actions: {read: true, send: null}});
		expect(result.isOk()).toBe(true);
	});

	test('refuses an action the integration does not have', async () => {
		const {handleSetAgentGrantsRoute} = await import('./route');
		const result = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {writeNotes: true}}));

		expect(result.unwrapErr().kind).toBe('validation_error');
		expect(setAgentGrants).not.toHaveBeenCalled();
	});

	test("refuses turning on an action the connection's sign-in didn't cover, but not turning it off", async () => {
		const credential = {accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null, scopes: ['openid'], email: 'alex@example.com'};
		getConnectionWithCredential.mockResolvedValue(
			Ok({
				id: 'conn-1',
				integrationId: 'google',
				orgId: 'org-1',
				ownerUserId: 'user-1',
				sharedWithEveryone: false,
				shares: [],
				account: 'alex@example.com',
				createdAt: new Date(),
				defaults: [],
				credentialRejectedAt: null,
				credential: `enc:${JSON.stringify(credential)}`,
			}),
		);

		const {handleSetAgentGrantsRoute} = await import('./route');
		const on = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {readFiles: true}}));
		expect(on.unwrapErr()).toMatchObject({kind: 'validation_error', message: "Google didn't allow Read files at sign-in. Sign in to Google again to allow it."});
		expect(setAgentGrants).not.toHaveBeenCalled();

		const off = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {readFiles: false}}));
		expect(off.isOk()).toBe(true);
		expect(setAgentGrants).toHaveBeenCalledWith({agentId: 'agent-1', connectionId: 'conn-1', actions: {readFiles: false}});
	});

	test('refuses a connection outside the organization', async () => {
		getConnectionWithCredential.mockResolvedValue(Ok(null));

		const {handleSetAgentGrantsRoute} = await import('./route');
		const result = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {read: true}}));

		expect(result.unwrapErr().kind).toBe('not_found');
		expect(setAgentGrants).not.toHaveBeenCalled();
	});
});

describe('MCP clients', () => {
	const shared = {...agentRow, ownerUserId: null, createdById: 'user-1'};
	const grants = [
		{id: 'grant-1', clientName: 'Claude', userId: 'user-1', createdAt: new Date('2026-10-01T00:00:00Z')},
		{id: 'grant-2', clientName: 'ChatGPT', userId: 'user-2', createdAt: new Date('2026-10-02T00:00:00Z')},
	];

	test('whoever may change the agent sees every client, with who signed each in, and signs out any', async () => {
		getAgent.mockResolvedValue(Ok(shared));
		listAgentOAuthGrants.mockResolvedValue(Ok(grants));
		const {handleListMcpClientsRoute, handleDisconnectMcpClientRoute} = await import('./route');
		const listed = await handleListMcpClientsRoute(makeRequest({agentId: 'agent-1'}));
		const disconnected = await handleDisconnectMcpClientRoute(makeRequest({agentId: 'agent-1', grantId: 'grant-2'}));

		expect(listAgentOAuthGrants).toHaveBeenCalledWith('org-1', 'agent-1', undefined);
		expect(listed.unwrap().clients).toEqual([
			{id: 'grant-1', name: 'Claude', connectedAt: '2026-10-01T00:00:00.000Z', connectedBy: null, mine: true},
			{id: 'grant-2', name: 'ChatGPT', connectedAt: '2026-10-02T00:00:00.000Z', connectedBy: null, mine: false},
		]);
		expect(disconnected.isOk()).toBe(true);
		expect(deleteOAuthGrant).toHaveBeenCalledWith('org-1', 'agent-1', 'grant-2', undefined);
	});

	test('a member who only uses a shared agent sees and signs out the clients they signed in themselves', async () => {
		requireViewer.mockResolvedValue(Ok(member));
		getAgent.mockResolvedValue(Ok(shared));
		listAgentOAuthGrants.mockResolvedValue(Ok([grants[1]]));
		deleteOAuthGrant.mockResolvedValue(Ok(false));
		const {handleListMcpClientsRoute, handleDisconnectMcpClientRoute} = await import('./route');
		const listed = await handleListMcpClientsRoute(makeRequest({agentId: 'agent-1'}));
		const theirs = await handleDisconnectMcpClientRoute(makeRequest({agentId: 'agent-1', grantId: 'grant-1'}));

		expect(listAgentOAuthGrants).toHaveBeenCalledWith('org-1', 'agent-1', 'user-2');
		expect(listed.unwrap().clients).toEqual([expect.objectContaining({id: 'grant-2', mine: true})]);
		expect(deleteOAuthGrant).toHaveBeenCalledWith('org-1', 'agent-1', 'grant-1', 'user-2');
		expect(theirs.unwrapErr().kind).toBe('not_found');
	});
});

describe('who may change a shared agent', () => {
	const shared = {...agentRow, ownerUserId: null, createdById: 'user-1'};
	const params = {agentId: 'agent-1', connectionId: 'conn-1'};

	test('a member who only uses it may not rename, reset, revoke, share or delete it, nor change its access', async () => {
		requireViewer.mockResolvedValue(Ok(member));
		getAgent.mockResolvedValue(Ok(shared));
		const route = await import('./route');
		const refused = await Promise.all([
			route.handleRenameAgentRoute(makeRequest(params, {name: 'Theirs'})),
			route.handleResetAgentPasswordRoute(makeRequest(params)),
			route.handleSetAgentRevokedRoute(makeRequest(params, {revoked: true})),
			route.handleShareAgentRoute(makeRequest(params)),
			route.handleDeleteAgentRoute(makeRequest(params)),
			route.handleSetAgentGrantsRoute(makeRequest(params, {actions: {read: true}})),
		]);

		expect(refused.map((result) => result.unwrapErr().kind)).toEqual(['forbidden', 'forbidden', 'forbidden', 'forbidden', 'forbidden', 'forbidden']);
		expect(renameAgent).not.toHaveBeenCalled();
		expect(updateAgent).not.toHaveBeenCalled();
		expect(deleteAgent).not.toHaveBeenCalled();
		expect(setAgentGrants).not.toHaveBeenCalled();
	});

	test('whoever made it changes it, member or not, and so does the organization’s owner', async () => {
		getAgent.mockResolvedValue(Ok({...shared, createdById: 'user-2'}));
		const {handleRenameAgentRoute} = await import('./route');
		const byOwner = await handleRenameAgentRoute(makeRequest(params, {name: 'Ours'}));
		requireViewer.mockResolvedValue(Ok(member));
		const byMaker = await handleRenameAgentRoute(makeRequest(params, {name: 'Ours'}));

		expect(byOwner.isOk()).toBe(true);
		expect(byMaker.isOk()).toBe(true);
		expect(renameAgent).toHaveBeenCalledTimes(2);
	});

	test('another member’s own agent is not found, even for the owner', async () => {
		getAgent.mockResolvedValue(Ok(null));
		const {handleGetAgentRoute, handleDeleteAgentRoute} = await import('./route');
		const got = await handleGetAgentRoute(makeRequest(params));
		const deleted = await handleDeleteAgentRoute(makeRequest(params));

		expect(getAgent).toHaveBeenCalledWith(expect.objectContaining({orgId: 'org-1', userId: 'user-1'}), 'agent-1');
		expect(got.unwrapErr().kind).toBe('not_found');
		expect(deleted.unwrapErr().kind).toBe('not_found');
		expect(deleteAgent).not.toHaveBeenCalled();
	});

	test('a shared agent reaches only connections shared with everyone, so a setting on any other is refused', async () => {
		getAgent.mockResolvedValue(Ok(shared));
		const {handleSetAgentGrantsRoute} = await import('./route');
		const own = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {read: true}}));
		expect(own.unwrapErr()).toMatchObject({kind: 'validation_error', message: 'A shared agent reaches only connections shared with everyone'});
		expect(setAgentGrants).not.toHaveBeenCalled();

		getConnectionWithCredential.mockResolvedValue(
			Ok({
				id: 'conn-1',
				integrationId: 'email',
				orgId: 'org-1',
				ownerUserId: 'user-1',
				sharedWithEveryone: true,
				shares: [],
				account: 'team@example.com',
				createdAt: new Date(),
				tools: null,
				name: null,
				defaults: [],
				credentialRejectedAt: null,
				credential: 'enc:{}',
			}),
		);
		const sharedConnection = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {read: true}}));
		expect(sharedConnection.isOk()).toBe(true);
		expect(setAgentGrants).toHaveBeenCalledWith({agentId: 'agent-1', connectionId: 'conn-1', actions: {read: true}});
	});
});

describe('the built-in agent’s settings', () => {
	const builtIn = {...agentRow, providerId: 'proxy', ownerUserId: null, createdById: null};
	const params = {agentId: 'agent-1', connectionId: 'conn-1'};
	const connectionOf = (ownerUserId: string, sharedWithEveryone: boolean) =>
		Ok({
			id: 'conn-1',
			integrationId: 'email',
			orgId: 'org-1',
			ownerUserId,
			sharedWithEveryone,
			shares: [],
			account: 'sam@example.com',
			createdAt: new Date(),
			tools: null,
			name: null,
			defaults: [],
			credentialRejectedAt: null,
			credential: 'enc:{}',
		});

	test('are changed on a member’s own connection by that member, owner of the organization or not', async () => {
		getAgent.mockResolvedValue(Ok(builtIn));
		requireViewer.mockResolvedValue(Ok(member));
		getConnectionWithCredential.mockResolvedValue(connectionOf('user-2', false));
		const {handleSetAgentGrantsRoute} = await import('./route');
		const result = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {send: false}}));

		expect(result.isOk()).toBe(true);
		expect(setAgentGrants).toHaveBeenCalledWith({agentId: 'agent-1', connectionId: 'conn-1', actions: {send: false}});
	});

	test('are not changed by a member a connection is shared with by name, nor by the organization’s owner on another member’s own', async () => {
		getAgent.mockResolvedValue(Ok(builtIn));
		const {handleSetAgentGrantsRoute} = await import('./route');
		requireViewer.mockResolvedValue(Ok(member));
		getConnectionWithCredential.mockResolvedValue(connectionOf('user-1', false));
		const sharedByName = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {send: false}}));
		requireViewer.mockResolvedValue(Ok(owner));
		getConnectionWithCredential.mockResolvedValue(connectionOf('user-2', false));
		const othersOwn = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {send: false}}));

		expect(sharedByName.unwrapErr().kind).toBe('forbidden');
		expect(othersOwn.unwrapErr().kind).toBe('forbidden');
		expect(setAgentGrants).not.toHaveBeenCalled();
	});

	test('are changed on a connection shared with everyone by whoever’s it is and the organization’s owner alone', async () => {
		getAgent.mockResolvedValue(Ok(builtIn));
		getConnectionWithCredential.mockResolvedValue(connectionOf('user-2', true));
		const {handleSetAgentGrantsRoute} = await import('./route');
		const byOrgOwner = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {send: false}}));
		requireViewer.mockResolvedValue(Ok(member));
		const byConnectionOwner = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {send: false}}));
		requireViewer.mockResolvedValue(Ok({...member, userId: 'user-3'}));
		const byAnotherMember = await handleSetAgentGrantsRoute(makeRequest(params, {actions: {send: false}}));

		expect(byOrgOwner.isOk()).toBe(true);
		expect(byConnectionOwner.isOk()).toBe(true);
		expect(byAnotherMember.unwrapErr().kind).toBe('forbidden');
	});
});

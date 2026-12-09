import {Err, Ok, type Result} from 'ts-results-es';
import type {z} from 'zod';

import {ApiErr, type ApiError, Do, parseSchema, requirePresent} from '@proxy/utils';
import {
	type AgentLogin,
	type agentListSchema,
	type agentPasswordSchema,
	createAgentBodySchema,
	type createdAgentSchema,
	type mcpClientListSchema,
	renameAgentBodySchema,
	setGrantsBodySchema,
	setRevokedBodySchema,
} from '@proxy/contracts/agents';
import {deleteAgent, getAgent, listAgents, renameAgent, setAgentGrants, shareAgent, updateAgent, type AgentRow} from '@proxy/db/agent';
import {deleteOAuthGrant, listAgentOAuthGrants} from '@proxy/db/oauth';
import {listMemberNames} from '@proxy/db/organization';
import type {MemberViewer} from '@proxy/db/viewer';
import {findAgentProvider} from '@proxy/utils/agent-providers';

import {requireConnection, requireManaged, type StoredConnectionRow} from '../connections/managed';
import {refuseUnavailable, unavailableActions} from '../connections/unavailable';
import type {AuthenticatedRequest} from '../server/middleware/require-auth';
import {parseActionChanges, requireIntegration} from '../utils/connection-actions';
import {manages} from '../utils/manages';
import {requireViewer, type OrgViewer} from '../utils/user-org';
import {closeAgentsBrowsers} from '../native/browser/sessions';
import {respond, respondAll} from './agent-response';
import {createAgentLogin, parseAgentName} from './create-agent-login';
import {generatePassword} from './credentials';

// An agent is a member's own, which nobody else in the organization sees, or shared with every
// member of it. A shared one is changed, revoked, deleted and given its settings by whoever made it
// and the organization's owner; everyone else sees it as it is.

function agentIdOf(request: AuthenticatedRequest): string {
	return request.params.agentId ?? '';
}

/** An agent the viewer sees: not found for any other. */
function requireAgent(viewer: MemberViewer, agentId: string): Promise<Result<AgentRow, ApiError>> {
	return Do(async ($) => {
		return $(requirePresent($(await getAgent(viewer, agentId)), ApiErr.notFound('agent', agentId)));
	});
}

// Whether the viewer may change an agent they see: their own, or a shared one they made or whose
// organization they own (utils/manages.ts).
function managesAgent(viewer: OrgViewer, row: AgentRow): boolean {
	return manages(viewer, {ownerUserId: row.ownerUserId, byId: row.createdById});
}

/** An agent the viewer may change (`managesAgent`); forbidden for a shared one they only use. */
function requireManagedAgent(viewer: OrgViewer, agentId: string): Promise<Result<AgentRow, ApiError>> {
	return Do(async ($) => {
		const row = $(await requireAgent(viewer, agentId));
		if (!managesAgent(viewer, row)) {
			return $(Err(ApiErr.forbidden()));
		}
		return row;
	});
}

/** The agents the person sees in the organization they work in: its shared ones and their own. */
export function handleListAgentsRoute(request: AuthenticatedRequest): Promise<Result<z.infer<typeof agentListSchema>, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		return {agents: $(await respondAll($(await listAgents(viewer))))};
	});
}

export function handleGetAgentRoute(request: AuthenticatedRequest): Promise<Result<AgentLogin, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		return $(await respond($(await requireAgent(viewer, agentIdOf(request)))));
	});
}

/** The only time the password is sent; Personal Agent Proxy keeps its hash. A new agent follows every default. */
export function handleCreateAgentRoute(request: AuthenticatedRequest): Promise<Result<z.infer<typeof createdAgentSchema>, ApiError>> {
	return Do(async ($) => {
		const {providerId, name, shared} = $(parseSchema(createAgentBodySchema, request.body));
		const viewer = $(await requireViewer(request));
		const {agent, password} = $(await createAgentLogin(viewer, providerId, {name, shared}));
		return {agent: $(await respond(agent)), password};
	});
}

/** A new password, sent this once; the old one stops working. */
export function handleResetAgentPasswordRoute(request: AuthenticatedRequest): Promise<Result<z.infer<typeof agentPasswordSchema>, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		const agent = $(await requireManagedAgent(viewer, agentIdOf(request)));
		$(requireNotBuiltIn(agent));
		const password = generatePassword();
		const updated = $(await updateAgent(viewer.orgId, agent.id, {passwordHash: await Bun.password.hash(password)}));
		if (!updated) {
			return $(Err(ApiErr.notFound('agent', agent.id)));
		}
		return {password};
	});
}

/** Renames an agent, `{name}`: what it is called here, in the activity log and to the agent itself. */
export function handleRenameAgentRoute(request: AuthenticatedRequest): Promise<Result<AgentLogin, ApiError>> {
	return Do(async ($) => {
		const body = $(parseSchema(renameAgentBodySchema, request.body));
		const name = $(parseAgentName(body.name));
		const viewer = $(await requireViewer(request));
		const agent = $(await requireManagedAgent(viewer, agentIdOf(request)));
		const renamed = $(await renameAgent(viewer.orgId, agent.id, name));
		if (!renamed) {
			return $(Err(ApiErr.notFound('agent', agent.id)));
		}
		return $(await respond({...agent, name}));
	});
}

function isBuiltIn(agent: {providerId: string}): boolean {
	return findAgentProvider(agent.providerId)?.connects === 'built-in';
}

// The built-in login, which every persona of the Chat page acts through, is neither revoked nor
// deleted, which would silence them all (a persona is deleted on the Chat page), nor given a
// password: nothing signs in with it.
function requireNotBuiltIn(agent: {providerId: string}): Result<void, ApiError> {
	if (isBuiltIn(agent)) {
		return Err(ApiErr.forbidden());
	}
	return Ok(undefined);
}

/** A revoked agent can't sign in, and is shown nothing it could reach before. */
export function handleSetAgentRevokedRoute(request: AuthenticatedRequest): Promise<Result<AgentLogin, ApiError>> {
	return Do(async ($) => {
		const {revoked} = $(parseSchema(setRevokedBodySchema, request.body));
		const viewer = $(await requireViewer(request));
		const agent = $(await requireManagedAgent(viewer, agentIdOf(request)));
		$(requireNotBuiltIn(agent));
		const updated = $(await updateAgent(viewer.orgId, agent.id, {revokedAt: revoked ? new Date() : null}));
		if (!updated) {
			return $(Err(ApiErr.notFound('agent', agent.id)));
		}
		return $(await respond($(await requireAgent(viewer, agent.id))));
	});
}

export function handleDeleteAgentRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		const agent = $(await requireManagedAgent(viewer, agentIdOf(request)));
		$(requireNotBuiltIn(agent));
		// Its tabs' browsers closed first: deleting it deletes their rows, which would leave them running.
		$(await closeAgentsBrowsers(agent.id));
		const deleted = $(await deleteAgent(viewer.orgId, agent.id));
		if (!deleted) {
			return $(Err(ApiErr.notFound('agent', agent.id)));
		}
	});
}

/**
 * `POST /api/agents/:agentId/share`: shares the person's own agent with every member of its
 * organization, for good: it reaches the shared connections alone from then on, so its settings on
 * the person's own connections go. What it did on the shared connections so far becomes everyone's
 * with it; its requests on any other connection stay the person's, with the tasks they were made
 * for (`shareAgent`).
 */
export function handleShareAgentRoute(request: AuthenticatedRequest): Promise<Result<AgentLogin, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		const agent = $(await requireManagedAgent(viewer, agentIdOf(request)));
		$(await shareAgent(agent.id));
		return $(await respond($(await requireAgent(viewer, agent.id))));
	});
}

/**
 * Sets the agent's own settings for actions of a connection, such as `{actions: {send: false}}`;
 * `null` returns an action to the connection's default. An action the integration doesn't have is
 * refused, and so is turning on one the connection's sign-in didn't cover. A shared agent reaches
 * only the connections shared with every member, so a setting on any other is refused for it. The
 * built-in agent, which every persona of the Chat page acts through as whoever talks to it, reaches
 * every connection: its settings on one are changed by whoever changes the connection's defaults.
 */
export function handleSetAgentGrantsRoute(request: AuthenticatedRequest): Promise<Result<AgentLogin, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		const agentId = agentIdOf(request);
		const agent = $(await requireAgent(viewer, agentId));
		const connection = $(await requireGrantable(viewer, agent, request.params.connectionId ?? ''));
		const integration = $(requireIntegration(connection));
		const actions = $(parseActionChanges(integration, setGrantsBodySchema, request.body));
		$(refuseUnavailable(integration, unavailableActions(connection), actions));

		$(await setAgentGrants({agentId, connectionId: connection.id, actions}));
		return $(await respond($(await requireAgent(viewer, agentId))));
	});
}

// The connection the viewer may give the agent settings on: for the built-in agent, one whose
// defaults they change; for any other, one it reaches, of an agent they change.
function requireGrantable(viewer: OrgViewer, agent: AgentRow, connectionId: string): Promise<Result<StoredConnectionRow, ApiError>> {
	return Do(async ($) => {
		if (isBuiltIn(agent)) {
			return $(await requireManaged(viewer, connectionId));
		}
		if (!managesAgent(viewer, agent)) {
			return $(Err(ApiErr.forbidden()));
		}
		const connection = $(await requireConnection(viewer, connectionId));
		if (agent.ownerUserId === null && !connection.sharedWithEveryone) {
			return $(Err(ApiErr.validationError('A shared agent reaches only connections shared with everyone')));
		}
		return connection;
	});
}

/**
 * The MCP clients signed in as the agent, such as Claude, newest first: every one for whoever may
 * change the agent, and the ones the person signed in themselves for anyone else who sees it.
 */
export function handleListMcpClientsRoute(request: AuthenticatedRequest): Promise<Result<z.infer<typeof mcpClientListSchema>, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		const agent = $(await requireAgent(viewer, agentIdOf(request)));
		const grants = $(await listAgentOAuthGrants(viewer.orgId, agent.id, managesAgent(viewer, agent) ? undefined : viewer.userId));
		const names = $(await listMemberNames(grants.map((grant) => ({orgId: viewer.orgId, userId: grant.userId}))));
		return {
			clients: grants.map((grant) => ({
				id: grant.id,
				name: grant.clientName,
				connectedAt: grant.createdAt.toISOString(),
				connectedBy: names.find((member) => member.userId === grant.userId)?.name ?? null,
				mine: grant.userId === viewer.userId,
			})),
		};
	});
}

/**
 * Signs one MCP client out of the agent; it has to be connected again. Whoever may change the agent
 * signs out any; anyone else who sees it, one they signed in themselves.
 */
export function handleDisconnectMcpClientRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		const agent = $(await requireAgent(viewer, agentIdOf(request)));
		const grantId = request.params.grantId ?? '';
		const deleted = $(await deleteOAuthGrant(viewer.orgId, agent.id, grantId, managesAgent(viewer, agent) ? undefined : viewer.userId));
		if (!deleted) {
			return $(Err(ApiErr.notFound('MCP client', grantId)));
		}
	});
}

import {randomUUID} from 'node:crypto';

import {Err, Ok, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';
import {getAgentById, type AgentRow, type SignedInAgent} from '@proxy/db/agent';
import type {agentAccessSchema, ToolResult} from '@proxy/contracts/agent-side';
import {logAgentRequest} from '@proxy/db/audit';
import {listConnectionsWithCredential, type ConnectionRow} from '@proxy/db/connection';
import type {Viewer} from '@proxy/db/viewer';
import {
	applies,
	effectiveActions,
	findCollection,
	findTool,
	integrationTools,
	missingAction,
	type ApiTool,
	type Collection,
	type CollectionTool,
	type Integration,
	type Condition,
	type OwnSettings,
	type ServerTool,
	type Tool,
	TOOLS_COLLECTION_ID,
} from '@proxy/integrations';

import {ownerOf} from '../blobs/blobs';
import {connectionPage} from '../connections/connection-page';
import {refreshServerTools, unlessToolGone, withFreshTools, withToolListed} from '../connections/custom/refresh-tools';
import {apiIntegration} from '../connections/integrations';
import {callServerTool, guardedActions, listsServerTools} from '../connections/mcp/server-tools';
import {toolMetrics} from '../observability/metrics';
import {noteRejectedSignIn} from '../connections/rejected-sign-in';
import {connectionGrant, type ConnectionGrant, needsSignIn, signInNeededError, unavailableActions, unavailableError} from '../connections/unavailable';
import {isRecordStore, type Connector, type DataRecord, type RecordStore, type RecordTarget, type RecordValues} from '../records/connector';
import {connectorFor} from '../records/connectors';
import {parseRecordValues} from '../records/record-values';
import {loadConnection, type LoadedConnection} from '../records/target';
import {log as serverLog} from '../observability/log';
import {integrationOf} from '../utils/connection-actions';
import {requireAppUrl} from '../oauth/oauth-config';
import {ensureSandboxConnection} from '../native/sandbox/connections';
import {ensureBrowserProfile} from '../native/browser/profiles';
import {offeredHere} from '../connections/offered';
import type {NativeToolRun} from '../native/tool';
import {requireOpenTask} from './tasks';
import {notGrantedText} from './summaries';
import {isPlainObject, parseToolParams} from './tool-params';

/**
 * The agent side, whichever way an agent comes in: the connections it can use, the tools it has
 * with each, and running one: a collection's, through its connector, a custom server's, called as
 * it is, or one of the integration's own, run here (native/tool.ts). Every run is made for one of
 * the agent's tasks (tasks.ts), checked against the agent's access as it is now and logged with
 * the task, a refused one too, and one the provider fails; one that can't be logged fails rather
 * than go unrecorded.
 */

/** What the agent can do with the connection, none of the `unavailable` actions its sign-in didn't cover among them. */
export function actionsOf(agent: AgentRow, connection: ConnectionRow, integration: Integration, unavailable: string[]): string[] {
	const own: OwnSettings = Object.fromEntries(agent.grants.filter((grant) => grant.connectionId === connection.id).map((grant) => [grant.actionId, grant.allowed]));
	return effectiveActions(
		integration,
		connection.defaults.map((stored) => stored.actionId),
		own,
		unavailable,
	);
}

/**
 * What an agent reaches, as a viewer of its organization's connections: for a member's own agent,
 * what that member uses, their own and those shared with them; for a shared agent, those shared
 * with every member alone.
 */
export function agentViewer(signedIn: SignedInAgent): Viewer {
	return {orgId: signedIn.orgId, userId: signedIn.ownerUserId};
}

export function requireAgent(signedIn: SignedInAgent): Promise<Result<AgentRow, ApiError>> {
	return Do(async ($) => {
		const agent = $(await getAgentById(signedIn.orgId, signedIn.agentId));
		return $(requirePresent(agent, ApiErr.unauthenticated()));
	});
}

/**
 * A connection the agent reaches, with its integration: one whose integration isn't offered here,
 * as browser profiles once their experiment is off, is not found, as it isn't listed.
 */
export function loadAgentConnection(signedIn: SignedInAgent, connectionId: string): Promise<Result<LoadedConnection, ApiError>> {
	return Do(async ($) => {
		const [loaded, offered] = await Promise.all([loadConnection(agentViewer(signedIn), connectionId), offeredHere(signedIn)]);
		const found = $(loaded);
		if (!offered(found.integration)) {
			return $(Err(ApiErr.notFound('connection', connectionId)));
		}
		return found;
	});
}

/**
 * Who the agent is and what it can do with each connection it reaches; connections it can't use,
 * or whose integration isn't offered here, are left out, but for one with no sign-in that it could use once signed in to again, listed with
 * nothing it can do (`signInNeeded`), so the agent can tell the person.
 */
export function listAgentConnections(signedIn: SignedInAgent): Promise<Result<z.infer<typeof agentAccessSchema>, ApiError>> {
	return Do(async ($) => {
		const agent = $(await requireAgent(signedIn));
		$(await ensureSandboxConnection(agentViewer(signedIn)));
		$(await ensureBrowserProfile({...agentViewer(signedIn), experiments: signedIn.experiments}));
		const offered = await offeredHere(signedIn);
		const connections = $(await listConnectionsWithCredential(agentViewer(signedIn))).flatMap((connection) => {
			const integration = integrationOf(connection);
			if (!integration || !offered(integration)) {
				return [];
			}
			const {unavailable, notGranted} = connectionGrant(connection);
			const actions = actionsOf(agent, connection, integration, unavailable);
			const signInNeeded = needsSignIn(connection);
			// What its settings give the agent, as they would once it is signed in to again.
			const usableOnceSignedIn = signInNeeded && actionsOf(agent, connection, integration, []).length > 0;
			if (actions.length === 0 && !usableOnceSignedIn) {
				return [];
			}
			return [
				{
					id: connection.id,
					integrationId: connection.integrationId,
					account: connection.account,
					shared: connection.sharedWithEveryone || connection.shares.length > 0,
					actions,
					name: connection.name,
					notGranted,
					signInNeeded,
				},
			];
		});
		return {agent: {id: agent.id, providerId: agent.providerId, name: agent.name}, connections};
	});
}

/**
 * A tool of a connection as the agent is given it: one it can run, `off` null, or one it can't,
 * `off` saying why, so it knows the tool is there and can ask the person rather than give up.
 */
export type AgentTool = {tool: Tool; off: string | null};

/**
 * Every tool of one connection the agent can use, or could once it is signed in to again: those it
 * can't run as off, with why; any other connection is not found, as it isn't among the agent's. A
 * custom server's are asked for again first where they are an hour old
 * (connections/custom/refresh-tools.ts).
 */
export function listAgentTools(signedIn: SignedInAgent, connectionId: string): Promise<Result<AgentTool[], ApiError>> {
	return Do(async ($) => {
		const agent = $(await requireAgent(signedIn));
		const loaded = $(await loadAgentConnection(signedIn, connectionId));
		if (actionsOf(agent, loaded.connection, loaded.integration, []).length === 0) {
			return $(Err(ApiErr.notFound('connection', connectionId)));
		}
		const {connection, integration} = await withFreshTools(loaded);
		return agentTools(agent, connection, integration);
	});
}

// A tool's description, with what of its action the connection's sign-in didn't grant.
function describedForConnection(tool: Tool, integration: Integration, notGranted: ConnectionGrant['notGranted']): Tool {
	const said = notGrantedText(integration, notGranted, [tool.action]);
	if (said === '') {
		return tool;
	}
	return {...tool, description: `${tool.description} For this connection, ${said}.`};
}

function agentTools(agent: AgentRow, connection: ConnectionRow & {credential: string | null}, integration: Integration): AgentTool[] {
	const {unavailable, notGranted} = connectionGrant(connection);
	const actions = actionsOf(agent, connection, integration, unavailable);
	return integrationTools(integration).map((tool) => {
		const missing = missingAction(tool, actions);
		return {tool: describedForConnection(tool, integration, notGranted), off: missing === undefined ? null : offReason(integration, agent, connection, unavailable, missing)};
	});
}

/**
 * Asks a connection's server for its tools again and keeps the new list, as the person can a custom
 * server's from the connection's page, for an agent that can use the connection, or could once it
 * is signed in to again; any other is not found, as it isn't among the agent's connections. Answers
 * with every tool, as listAgentTools does. Only a custom server's tools, and those an integration
 * passes on as its server lists them, are asked for: any other integration's are built in, so there
 * is nothing to ask for.
 */
export function refreshAgentTools(signedIn: SignedInAgent, connectionId: string): Promise<Result<AgentTool[], ApiError>> {
	return Do(async ($) => {
		const agent = $(await requireAgent(signedIn));
		const {connection, integration} = $(await loadAgentConnection(signedIn, connectionId));
		if (actionsOf(agent, connection, integration, []).length === 0) {
			return $(Err(ApiErr.notFound('connection', connectionId)));
		}
		if (!listsServerTools(connection)) {
			return $(Err(ApiErr.validationError(`${integration.name}’s tools are built in: only those a server lists, as a custom MCP server’s, can be asked for again.`)));
		}
		if (needsSignIn(connection)) {
			return $(Err(signInNeededError(integration, connection.account, connectionPage(signedIn.orgSlug, connection.id))));
		}
		const refreshed = $(await refreshServerTools(connection));
		return agentTools(agent, refreshed.connection, refreshed.integration);
	});
}

// Who calls and which way it came in: the web app's agent page, the MCP server, the built-in
// agent's own loop, or code in a sandbox, with the CLI's token (cli/route.ts).
export type AgentCaller = {agent: SignedInAgent; via: 'web' | 'mcp' | 'harness' | 'cli'};

/** Who runs a tool, and the task it is run for, by its id. */
export type TaskCaller = AgentCaller & {taskId: string};

// `actions` are what the agent can do with the connection, and `refuse` why it can't do another;
// `startedAt` is when the call came in, so the log can say how long it took.
type ToolRun<C extends Connector = Connector> = {
	caller: TaskCaller;
	target: RecordTarget;
	connector: C;
	tool: CollectionTool;
	actions: string[];
	refuse: (actionId: string) => ApiError;
	startedAt: number;
};

// A run on a collection that keeps its records, as every tool but a command on values typed in is.
type StoreRun = ToolRun<RecordStore>;

function recordTitle(collection: Collection, values: RecordValues): string | null {
	return values[collection.titleField]?.trim() || null;
}

export type Outcome = 'allowed' | 'denied' | 'failed';

/** The metrics' side of an entry: the kind of error alone of what went wrong, never the status. */
export function recordToolCall(caller: TaskCaller, connection: Pick<ConnectionRow, 'integrationId'>, action: string, outcome: Outcome, startedAt: number, error?: string): void {
	toolMetrics.recordToolCall({
		surface: caller.via,
		integration: connection.integrationId,
		action,
		outcome,
		durationMs: Date.now() - startedAt,
		errorKind: error?.split(' ')[0],
	});
}

// `query` is what a list searched for, and `error` what went wrong, for a failed run.
function log(run: ToolRun, outcome: Outcome, title: string | null, query: string | null = null, error?: string): Promise<Result<void, ApiError>> {
	recordToolCall(run.caller, run.target.connection, run.tool.operation, outcome, run.startedAt, error);
	return logAgentRequest({
		orgId: run.caller.agent.orgId,
		agentId: run.caller.agent.agentId,
		connectionId: run.target.connection.id,
		collectionId: run.target.collection.id,
		action: run.tool.operation,
		recordTitle: title,
		query,
		outcome,
		via: run.caller.via,
		taskId: run.caller.taskId,
		ownerUserId: run.caller.agent.ownerUserId,
		startedAt: run.startedAt,
		error,
	});
}

const httpCauseSchema = z.object({kind: z.literal('http'), status: z.number()});

/**
 * What the activity log keeps of what went wrong: the error's kind, with the provider's HTTP status
 * where it answered with one, as `provider_unreachable 429`; never the provider's words, which can
 * hold the person's data.
 */
export function failureOf(error: ApiError): string {
	const cause = 'cause' in error ? httpCauseSchema.safeParse(error.cause) : null;
	return cause?.success ? `${error.kind} ${cause.data.status}` : error.kind;
}

// What a call to the provider answered; one that failed is logged as failed first, with `title`
// and `query` as an allowed one would have been.
// The server's log of a provider failing: the error's kind and, for a request that failed, where
// it went and what came back as far as its status, never the provider's words.
const fetchCauseSchema = z.object({kind: z.string(), url: z.string().optional(), status: z.number().optional()});

function warnFailure(run: ToolRun, error: ApiError): void {
	const cause = 'cause' in error ? fetchCauseSchema.safeParse(error.cause) : null;
	const inner = 'cause' in error && error.cause instanceof Error ? {causeName: error.cause.name, causeMessage: error.cause.message} : {};
	serverLog.warn('A tool run failed at the provider', {
		kind: error.kind,
		integrationId: run.target.connection.integrationId,
		tool: run.tool.name,
		...(cause?.success ? {cause: cause.data} : {}),
		...inner,
	});
}

function logFailure<T>(run: ToolRun, answer: Result<T, ApiError>, title: string | null, query: string | null = null): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		if (answer.isErr()) {
			warnFailure(run, answer.error);
			$(await log(run, 'failed', title, query, failureOf(answer.error)));
		}
		return $(answer);
	});
}

/**
 * Runs one of the connection's tools with `params`, as its input schema describes them, for the
 * caller's task, which has to be one of the agent's and still under way; a run without one is
 * refused, unlogged. A connection the agent doesn't reach, or a tool its integration doesn't have,
 * is not found and not logged; a tool whose action, or the one it needs beside it, the agent
 * doesn't have is refused and logged as denied, saying how to allow it where the connection's
 * sign-in didn't cover the action. A run the provider fails, turning it down or out of reach, is
 * logged as failed, with what went wrong.
 */
export function runAgentTool(caller: TaskCaller, connectionId: string, toolName: string, params: unknown): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const startedAt = Date.now();
		// None of the three needs another's answer, so they are read at once; a refusal still comes in this order.
		const [agentRead, taskRead, connectionRead] = await Promise.all([requireAgent(caller.agent), requireOpenTask(caller.agent, caller.taskId), loadAgentConnection(caller.agent, connectionId)]);
		const agent = $(agentRead);
		$(taskRead);
		// A server's tool the kept list lacks may be one the server added since.
		const loaded = await withToolListed($(connectionRead), toolName);
		const {connection, integration} = loaded;
		const tool = $(requirePresent(findTool(integration, toolName), ApiErr.notFound('tool', toolName)));
		if (tool.kind === 'call' || tool.kind === 'native') {
			const ran = await noteRejectedSignIn(connection, connection.credential, await runParamsTool({caller, agent, connection, integration, startedAt}, tool, params));
			// And one it has may be one the server took away since.
			return $(tool.kind === 'call' ? await unlessToolGone(loaded, toolName, ran) : ran);
		}

		const collection = $(requirePresent(findCollection(integration, tool.collectionId), ApiErr.notFound('tool', toolName)));
		const unavailable = unavailableActions(connection);
		const run: ToolRun = {
			caller,
			target: {connection, collection, by: {agentId: caller.agent.agentId, taskId: caller.taskId}},
			connector: $(requirePresent(connectorFor(integration.id, collection.id), ApiErr.notFound('tool', toolName))),
			tool,
			actions: actionsOf(agent, connection, integration, unavailable),
			refuse: (actionId) => actionRefusal(caller.agent, integration, agent, connection, unavailable, actionId),
			startedAt,
		};

		// A list's search is logged, a refused one's too, so its params are read first.
		const listParams = tool.kind === 'list' ? $(parseToolParams(tool, params)) : null;
		const missing = [tool.action, tool.requires].find((actionId) => actionId !== undefined && !run.actions.includes(actionId));
		if (missing !== undefined) {
			$(await log(run, 'denied', null, searchOf(listParams)));
			return $(Err(run.refuse(missing)));
		}
		return $(await noteRejectedSignIn(connection, connection.credential, await execute(run, listParams ?? $(parseToolParams(tool, params)))));
	});
}

// What the person turns on for the agent, and where: its page's Permissions, at the agent's own
// address where this server knows its own.
export function permissionsAt(signedIn: Pick<SignedInAgent, 'orgSlug' | 'agentId'>): string {
	const appUrl = requireAppUrl();
	if (appUrl.isErr()) {
		return 'on your page in Personal Agent Proxy, under Permissions';
	}
	return `under Permissions at ${appUrl.value}/${signedIn.orgSlug}/agents/${signedIn.agentId}?tab=permissions`;
}

/**
 * The action to name for `actionId` being off: where it only counts with another, as Create files
 * with Read files, the furthest of those that is off, else itself. `actions` are those the person
 * turned on, the sign-in's gaps left in, so one they did turn on is never named as off.
 */
export function firstOff(integration: Integration, actions: string[], actionId: string, seen: string[] = []): string {
	const required = integration.actions.find((action) => action.id === actionId)?.requires;
	if (required === undefined || seen.includes(required) || actions.includes(required)) {
		return actionId;
	}
	return firstOff(integration, actions, required, [...seen, actionId]);
}

function labelOf(integration: Integration, actionId: string): string {
	return integration.actions.find((action) => action.id === actionId)?.label ?? actionId;
}

// Why the agent can't take an action, in a few words, as a tool it can't run is listed with: the
// connection not signed in, the sign-in not covering it, or the person not having turned it on.
function offReason(integration: Integration, agent: AgentRow, connection: ConnectionRow & {credential: string | null}, unavailable: string[], actionId: string): string {
	const chosen = actionsOf(agent, connection, integration, []);
	if (!chosen.includes(actionId)) {
		return `needs “${labelOf(integration, firstOff(integration, chosen, actionId))}”, which the person hasn’t turned on for you`;
	}
	if (needsSignIn(connection)) {
		return `${integration.name} isn’t signed in`;
	}
	return `needs “${labelOf(integration, unavailableOf(integration, unavailable, actionId))}”, which ${integration.name}’s sign-in didn’t allow`;
}

// The action the sign-in didn't cover that keeps the agent from `actionId`: itself, or the one it needs.
function unavailableOf(integration: Integration, unavailable: string[], actionId: string): string {
	const required = integration.actions.find((action) => action.id === actionId)?.requires;
	return unavailable.includes(actionId) || required === undefined ? actionId : required;
}

/**
 * Why an action is refused: the sign-in, naming the action it didn't cover, or the connection
 * having none, where signing in would allow it as the agent's settings stand; else the action the
 * person hasn't turned on for the agent, and where they would.
 */
export function actionRefusal(
	signedIn: Pick<SignedInAgent, 'orgSlug' | 'agentId'>,
	integration: Integration,
	agent: AgentRow,
	connection: ConnectionRow & {credential: string | null},
	unavailable: string[],
	actionId: string,
): ApiError {
	const chosen = actionsOf(agent, connection, integration, []);
	if (!chosen.includes(actionId)) {
		const label = labelOf(integration, firstOff(integration, chosen, actionId));
		return ApiErr.forbidden(
			`“${label}” isn’t turned on for you with ${integration.name} (${connection.account}), so nothing was sent. Ask the person to turn it on ${permissionsAt(signedIn)}, rather than working around it.`,
		);
	}
	if (needsSignIn(connection)) {
		return signInNeededError(integration, connection.account, connectionPage(signedIn.orgSlug, connection.id));
	}
	return unavailableError(integration, unavailableOf(integration, unavailable, actionId));
}

function searchOf(params: Record<string, string> | null): string | null {
	return params?.search?.trim() || null;
}

// What the activity log keeps of a tool's params: the JSON, all of it, so a sandbox command is
// there in full whatever came beside it.
function loggedParams(args: Record<string, unknown>): string | null {
	if (Object.keys(args).length === 0) {
		return null;
	}
	return JSON.stringify(args);
}

// One of the integration's own tools, by the runner its module names for it (native/tool.ts).
function runNativeTool(integration: Integration, tool: ApiTool, run: NativeToolRun): Promise<Result<string, ApiError>> {
	const runner = apiIntegration(integration.id)?.tools?.[tool.name];
	if (!runner) {
		return Promise.resolve(Err(ApiErr.notFound('tool', tool.name)));
	}
	return runner(run);
}

// Whether the person allowed the run by what they did, whatever the agent's access: for one of
// the integration's own tools whose module says so (native/tool.ts NativeToolAllowance).
function allowedAnyway(integration: Integration, tool: Tool, run: NativeToolRun): Promise<Result<boolean, ApiError>> {
	const allowance = tool.kind === 'native' ? apiIntegration(integration.id)?.allowances?.[tool.name] : undefined;
	if (!allowance) {
		return Promise.resolve(Ok(false));
	}
	return allowance(run);
}

// The action a run needs: the one the integration's module says for its params, for one of its
// own tools that has one (native/tool.ts NativeToolAction); for a server's tool that both makes
// and changes records, the one changing needs where its `id` names a record (`PassedTool`); else
// the tool's own.
function actionOfRun(integration: Integration, tool: Tool, run: NativeToolRun): Promise<Result<string, ApiError>> {
	if (tool.kind === 'call' && tool.updating !== undefined && typeof run.params.id === 'string' && run.params.id !== '') {
		return Promise.resolve(Ok(tool.updating));
	}
	const action = tool.kind === 'native' ? apiIntegration(integration.id)?.actions?.[tool.name] : undefined;
	if (!action) {
		return Promise.resolve(Ok(tool.action));
	}
	return action(run);
}

/** What a run is checked against: the agent, for the caller's task, on a connection as the agent reaches it now, since `startedAt`. */
export type RunTarget = {caller: TaskCaller; agent: AgentRow; connection: ConnectionRow & {credential: string | null}; integration: Integration; startedAt: number};

/** The agent and the connection a run of the caller's is for, read at once; the caller's task is the caller's to have checked. */
export function loadRunTarget(caller: TaskCaller, connectionId: string): Promise<Result<RunTarget, ApiError>> {
	return Do(async ($) => {
		const startedAt = Date.now();
		const [agentRead, connectionRead] = await Promise.all([requireAgent(caller.agent), loadAgentConnection(caller.agent, connectionId)]);
		const agent = $(agentRead);
		const {connection, integration} = $(connectionRead);
		return {caller, agent, connection, integration, startedAt};
	});
}

/** What the activity log keeps of a run: the collection and the action it is logged as, the record's title, and the params. */
export type RunEntry = {collection: string; action: string; title: string | null; query: string | null};

/**
 * The gate of a tool with params of its own, and of what code in a sandbox does as one does
 * (native/files/cli.ts), as a collection's read of a Google Drive's files: `work` is done where the agent has the tool's action, or the one the
 * integration's module says this run needs (native/tool.ts NativeToolAction), and the one it
 * needs beside it, or where the person allowed this very run by what they did, as by attaching
 * the file it reads. Logged as `entry`: refused, as denied, saying why; failed, with what went
 * wrong; or allowed. The entry's id is given before it is logged, so `work` can keep it.
 */
export function gateRun<T>(target: RunTarget, tool: Tool, params: Record<string, unknown>, entry: RunEntry, work: (entryId: string) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return gate(target, tool, params, entry, work, true);
}

/**
 * The gate of a run only asked about before it is made, as a push before its bytes are sent
 * (native/files/cli.ts): checked as `gateRun` checks it, and logged where it is refused or `work`
 * finds what would fail it, but not where it is allowed, which the run that follows is.
 */
export function gateAsked<T>(target: RunTarget, tool: Tool, params: Record<string, unknown>, entry: RunEntry, work: (entryId: string) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return gate(target, tool, params, entry, work, false);
}

function gate<T>(
	target: RunTarget,
	tool: Tool,
	params: Record<string, unknown>,
	entry: RunEntry,
	work: (entryId: string) => Promise<Result<T, ApiError>>,
	logsAllowed: boolean,
): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const {caller, agent, connection, integration, startedAt} = target;
		const entryId = randomUUID();
		const logRun = (outcome: Outcome, error?: string) => {
			recordToolCall(caller, connection, tool.action, outcome, startedAt, error);
			return logAgentRequest({
				id: entryId,
				orgId: caller.agent.orgId,
				agentId: caller.agent.agentId,
				connectionId: connection.id,
				collectionId: entry.collection,
				action: entry.action,
				recordTitle: entry.title,
				query: entry.query,
				outcome,
				via: caller.via,
				taskId: caller.taskId,
				ownerUserId: caller.agent.ownerUserId,
				startedAt,
				error,
			});
		};
		const unavailable = unavailableActions(connection);
		const actions = actionsOf(agent, connection, integration, unavailable);
		const run: NativeToolRun = {caller, connection, params, entryId};
		const action = $(await actionOfRun(integration, tool, run));
		// A server's tool whose params do more than its action says needs more (`BuiltInMcp.guards`).
		const guarded = tool.kind === 'call' ? guardedActions(connection, tool.name, params) : [];
		const missing = [action, tool.requires, ...guarded].find((actionId) => actionId !== undefined && !actions.includes(actionId));
		if (missing !== undefined && !$(await allowedAnyway(integration, tool, run))) {
			$(await logRun('denied'));
			return $(Err(actionRefusal(caller.agent, integration, agent, connection, unavailable, missing)));
		}
		const done = await work(entryId);
		if (done.isErr()) {
			$(await logRun('failed', failureOf(done.error)));
		}
		const value = $(done);
		if (logsAllowed) {
			$(await logRun('allowed'));
		}
		return value;
	});
}

// A tool with params of its own shape: a server's, called as it is, its params going to the server
// as given, which checks them against its own schema; or one of the integration's own,
// run by the api, whose answer comes back as text. Logged by the tool's name, with its params.
function runParamsTool(target: RunTarget, tool: ServerTool | ApiTool, params: unknown): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const args = params ?? {};
		if (!isPlainObject(args)) {
			return $(Err(ApiErr.validationError(`${tool.name} takes an object of params`)));
		}
		const {caller, connection, integration} = target;
		const entry = {collection: TOOLS_COLLECTION_ID, action: tool.name, title: null, query: loggedParams(args)};
		return $(
			await gateRun(target, tool, args, entry, async (entryId): Promise<Result<ToolResult, ApiError>> => {
				if (tool.kind === 'call') {
					return callServerTool(connection, ownerOf(caller.agent), tool.name, args);
				}
				return (await runNativeTool(integration, tool, {caller, connection, params: args, entryId})).map((text) => ({text}));
			}),
		);
	});
}

// What a tool answers an agent, of whatever kind: never what is never given to one, as a vault's
// secret's value (`Field.secret`), which the person reads on the connection's page and a command
// uses by name. Taken out here, once, so that no kind of tool answers with it.
async function execute(run: ToolRun, params: Record<string, string>): Promise<Result<ToolResult, ApiError>> {
	return (await executeKind(run, params)).map((answer) => withoutSecrets(run.target.collection, answer));
}

function withoutSecrets(collection: Collection, answer: ToolResult): ToolResult {
	const hidden = collection.fields.filter((field) => field.secret).map((field) => field.key);
	if (hidden.length === 0) {
		return answer;
	}
	const hide = (record: DataRecord): DataRecord => ({...record, values: Object.fromEntries(Object.entries(record.values).filter(([key]) => !hidden.includes(key)))});
	if ('records' in answer) {
		return {...answer, records: answer.records.map(hide)};
	}
	if ('record' in answer && answer.record !== null) {
		return {record: hide(answer.record)};
	}
	return answer;
}

// Only a command on values typed in runs on a collection that is only run; the catalog gives such
// a collection no other tool, so a run of another on it is a tool it doesn't have.
function executeKind(run: ToolRun, params: Record<string, string>): Promise<Result<ToolResult, ApiError>> {
	const {kind} = run.tool;
	if (kind === 'newCommand') {
		return newCommand(run, params);
	}
	const {connector} = run;
	if (!isRecordStore(connector)) {
		return Promise.resolve(Err(ApiErr.notFound('tool', run.tool.name)));
	}
	const stored: StoreRun = {...run, connector};
	if (kind === 'list') {
		return list(stored, params);
	}
	if (kind === 'get') {
		return get(stored, params.id ?? '');
	}
	if (kind === 'create') {
		return create(stored, params);
	}
	if (kind === 'update') {
		return update(stored, params);
	}
	if (kind === 'delete') {
		return remove(stored, params.id ?? '');
	}
	return command(stored, params.id ?? '');
}

// The params a write sets, without the record's id or the one a new record goes in.
function fieldsOf(params: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'id' && key !== 'parent'));
}

// A write or a command on a record it doesn't apply to, such as sending an email that isn't a
// draft, is a bad request rather than a matter of access, so it isn't logged.
function requireApplies(condition: Condition | undefined, record: DataRecord): Result<void, ApiError> {
	if (applies(condition, record.values)) {
		return Ok(undefined);
	}
	return Err(ApiErr.validationError(`Only for ${condition?.values.join(' or ')}`));
}

// A list opened inside a record, in a nested collection, is logged with that record's title.
function list(run: StoreRun, params: Record<string, string>): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const {filterField} = run.target.collection;
		const query = {search: searchOf(params), page: params.page ?? null, filter: filterField ? (params[filterField] ?? null) : null, parent: params.parent ?? null};
		const page = $(await logFailure(run, await run.connector.list(run.target, query), null, query.search));
		$(await log(run, 'allowed', page.trail?.at(-1)?.title ?? null, query.search));
		return page;
	});
}

function get(run: StoreRun, recordId: string): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const record = $(await logFailure(run, await run.connector.get(run.target, recordId), null));
		$(await log(run, 'allowed', recordTitle(run.target.collection, record.values)));
		return {record};
	});
}

// A write needs the action of each field holding anything, before it or after it, beyond its own:
// inviting guests to an event, or changing one they are invited to, needs Invite guests. One
// without it is refused and logged as denied, with the record's title where there is one.
function requireFieldActions(run: ToolRun, values: RecordValues, before: RecordValues = {}): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const missing = run.target.collection.fields.find(
			(field) => field.action !== undefined && !run.actions.includes(field.action) && [values[field.key], before[field.key]].some((value) => (value ?? '').trim() !== ''),
		);
		if (missing?.action === undefined) {
			return;
		}
		$(await log(run, 'denied', recordTitle(run.target.collection, {...before, ...values})));
		return $(Err(run.refuse(missing.action)));
	});
}

function create(run: StoreRun, params: Record<string, string>): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const runner = $(requirePresent(run.connector.create, ApiErr.notFound('tool', run.tool.name)));
		const values = $(parseRecordValues(run.target.collection, fieldsOf(params)));
		$(await requireFieldActions(run, values));
		const record = $(await logFailure(run, await runner(run.target, values, params.parent ?? null), recordTitle(run.target.collection, values)));
		$(await log(run, 'allowed', recordTitle(run.target.collection, record.values)));
		return {record};
	});
}

// Only the fields given change: the rest are the record's as it is.
function update(run: StoreRun, params: Record<string, string>): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const runner = $(requirePresent(run.connector.update, ApiErr.notFound('tool', run.tool.name)));
		const {collection} = run.target;
		const recordId = params.id ?? '';
		const before = $(await logFailure(run, await run.connector.get(run.target, recordId), null));
		$(requireApplies(run.tool.where, before));
		const current = Object.fromEntries(collection.fields.filter((field) => !field.system).map((field) => [field.key, before.values[field.key] ?? '']));
		const values = $(parseRecordValues(collection, {...current, ...fieldsOf(params)}));
		$(await requireFieldActions(run, values, before.values));
		const record = $(await logFailure(run, await runner(run.target, recordId, values, before), recordTitle(collection, values)));
		$(await log(run, 'allowed', recordTitle(collection, record.values)));
		return {record};
	});
}

function remove(run: StoreRun, recordId: string): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const runner = $(requirePresent(run.connector.remove, ApiErr.notFound('tool', run.tool.name)));
		const before = $(await logFailure(run, await run.connector.get(run.target, recordId), null));
		$(requireApplies(run.tool.where, before));
		$(await logFailure(run, await runner(run.target, recordId), recordTitle(run.target.collection, before.values)));
		$(await log(run, 'allowed', recordTitle(run.target.collection, before.values)));
		return {record: null};
	});
}

function command(run: StoreRun, recordId: string): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const runner = $(requirePresent(run.connector.commands?.[run.tool.operation], ApiErr.notFound('tool', run.tool.name)));
		const before = $(await logFailure(run, await run.connector.get(run.target, recordId), null));
		$(requireApplies(run.tool.where, before));
		const record = $(await logFailure(run, await runner(run.target, recordId), recordTitle(run.target.collection, before.values)));
		$(await log(run, 'allowed', recordTitle(run.target.collection, before.values)));
		return {record};
	});
}

function newCommand(run: ToolRun, params: Record<string, string>): Promise<Result<ToolResult, ApiError>> {
	return Do(async ($) => {
		const runner = $(requirePresent(run.connector.newCommands?.[run.tool.operation], ApiErr.notFound('tool', run.tool.name)));
		const values = $(parseRecordValues(run.target.collection, params));
		const record = $(await logFailure(run, await runner(run.target, values), recordTitle(run.target.collection, values)));
		// Titled as it came back where it did, as an attachment read by its number is by its name.
		$(await log(run, 'allowed', (record && recordTitle(run.target.collection, record.values)) ?? recordTitle(run.target.collection, values)));
		return {record};
	});
}

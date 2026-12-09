import {findIntegration, integrationFor} from '@proxy/integrations';
import type {AgentConnection} from '@proxy/contracts/agent-side';

import type {AgentTool} from './tools';

/**
 * Connections and tools as an agent is given them, by `pap.connections()` and `pap.tools()` in a
 * script and in the instructions it is given when it connects.
 */

// "Read, Archive, Send": what the actions are called, in the catalog's order, those the agent has
// (`on`) or the rest; a custom server's tools by their titles.
function describeActions(connection: AgentConnection, on: boolean): string {
	const integration = integrationFor(connection);
	return (integration?.actions ?? [])
		.filter((action) => connection.actions.includes(action.id) === on)
		.map((action) => action.label)
		.join(', ');
}

/**
 * A connection by its integration, and the name the person gave it where they did: what the agent
 * can do with it, and what the person hasn't turned on for it or its sign-in didn't allow, so it
 * knows to ask rather than think it can't be done. One that isn't signed in says so instead.
 */
export function connectionSummary(connection: AgentConnection) {
	const off = connection.signInNeeded ? '' : describeActions(connection, false);
	return {
		connection: connection.id,
		integration: findIntegration(connection.integrationId)?.name ?? connection.integrationId,
		...(connection.name === null ? {} : {name: connection.name}),
		account: connection.account,
		shared: connection.shared,
		can: describeActions(connection, true),
		...(off === '' ? {} : {off}),
		...(connection.signInNeeded ? {signInNeeded: true} : {}),
	};
}

/** A tool: what it does, and its params as JSON Schema; one the agent can't run says why instead of its params. */
export function toolSummary({tool, off}: AgentTool) {
	if (off !== null) {
		return {name: tool.name, description: tool.description, off};
	}
	return {name: tool.name, description: tool.description, params: tool.inputSchema};
}

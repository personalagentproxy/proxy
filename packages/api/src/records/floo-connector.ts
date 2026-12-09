import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do} from '@proxy/utils';

import {FLOO} from '../connections/floo/floo-mcp';
import {callMcpToolFor} from '../connections/mcp/mcp-session';
import type {DataRecord, RecordTarget, RecordValues, RunOnly} from './connector';

/**
 * Floo's apps, through its MCP server with the connection's tokens, as Exa's searches and pages
 * are: only run, never listed, opened or kept. Each command runs one of Floo's tools and answers
 * with what the tool answered, as Floo wrote it.
 */

function run(tool: string, args: (name: string) => Record<string, unknown>, needsApp: boolean) {
	return (target: RecordTarget, values: RecordValues): Promise<Result<DataRecord, ApiError>> =>
		Do(async ($) => {
			const name = (values.name ?? '').trim();
			if (needsApp && !name) {
				return $(Err(ApiErr.validationError('Say which app')));
			}
			const text = $(await callMcpToolFor(FLOO, target.connection, tool, args(name)));
			return {id: 'app', values: {name, results: text}, updatedAt: new Date().toISOString()};
		});
}

export const flooConnector: RunOnly = {
	newCommands: {
		list: run('list_apps', () => ({}), false),
		logs: run('get_logs', (name) => ({app: name}), true),
		make: run('create_app', (name) => ({name}), true),
		deploy: run('plan_deploy', (name) => ({app: name}), true),
		configure: run('set_env_var', (name) => ({app: name}), true),
	},
};

import {Err, type Result} from 'ts-results-es';
import {ApiErr, type ApiError, Do, parseSchema, requirePresent} from '@proxy/utils';
import type {SignedInAgent} from '@proxy/db/agent';
import {type AgentTask, finishTaskBodySchema, startTaskBodySchema} from '@proxy/contracts/agent-side';
import {TASK_LEFT_OPEN_AFTER_MS, TASK_REOPENABLE_FOR_MS, taskEndedLongAgo} from '@proxy/utils/tasks';
import {type AgentTaskRow, createAgentTask, finishAgentTask as markAgentTaskFinished, getAgentTask, touchAgentTask} from '@proxy/db/task';

import type {AgentCaller} from './tools';

/**
 * Tasks: what an agent set out to do with Personal Agent Proxy. Before anything else, an agent
 * starts one, naming it and saying what the person asked for; it gives the task's id with every
 * call it makes, which the activity log keeps with the request; and it finishes the task when it is
 * done, saying what it did where it says. So the person can see which request was made for what.
 * An agent can have any number of tasks under way at once, each with calls of its own.
 *
 * When an agent splits a task among sub-agents of its own, which sign in as it does, it starts a
 * sub-task for each part, with the task as its parent, so the tasks of one job form a tree the
 * person can follow. The parent is one of the agent's own tasks not finished. Finishing a task
 * finishes its sub-tasks still under way too. A task the agent left open, never finished with
 * nothing done for it in 20 minutes, is taken up again by the next call made for it within 20
 * minutes more; after that it stays ended, and a call for it is refused as one for a task finished
 * is (@proxy/utils/tasks), though finishing it still keeps what the agent says it did.
 */

const MAX_TITLE = 120;
const MAX_GOAL = 2000;
const MAX_OUTCOME = 2000;
// Why a task can't be worked on any more, where it, or a task above it, was finished since it was
// read, or left open too long ago to be taken up again; or, left open, a task above it was
// finished without it (@proxy/utils/tasks).
const finishedAbove = (task: Pick<AgentTaskRow, 'id' | 'title'>) =>
	`Task ${task.id} (${task.title}), or a task it is part of, is finished. Start a new task for what you are doing now, and give its id as task.`;
const minutes = (ms: number) => Math.round(ms / 60_000);
// Why a task left open more than 20 minutes ago can't be worked on (@proxy/utils/tasks): how long
// it had nothing done for it, and how to keep the next one open.
const leftOpenLongAgo = (task: Pick<AgentTaskRow, 'id' | 'title'>) =>
	`Task ${task.id} (${task.title}) has ended: nothing was done for it for ${minutes(TASK_LEFT_OPEN_AFTER_MS)} minutes, so it was left open, and no call took it up again within ${minutes(TASK_REOPENABLE_FOR_MS)} minutes more. Start a new task for what you are doing now, and give its id as task. Any call made for a task keeps it open: while you work on something else for longer, make one for it at least every ${minutes(TASK_LEFT_OPEN_AFTER_MS)} minutes.`;

function toResponse(task: AgentTaskRow): AgentTask {
	return {
		task: task.id,
		parent: task.parentId,
		title: task.title,
		goal: task.goal,
		startedAt: task.createdAt.toISOString(),
		finishedAt: task.finishedAt?.toISOString() ?? null,
		outcome: task.outcome,
	};
}

/**
 * Starts a task for the agent: `{title, goal}`, both trimmed and neither empty, and `parent` where
 * it is a sub-task, the id of one of the agent's tasks not finished, taken up again where it was
 * left open.
 */
export function startAgentTask(caller: AgentCaller, args: unknown): Promise<Result<AgentTask, ApiError>> {
	return Do(async ($) => {
		const parsed = $(parseSchema(startTaskBodySchema, args));
		const title = parsed.title.trim();
		const goal = parsed.goal.trim();
		if (title === '') {
			return $(Err(ApiErr.validationError('The task needs a title: what it is, in a few words.')));
		}
		if (title.length > MAX_TITLE) {
			return $(Err(ApiErr.validationError(`The title is ${title.length} characters long; keep it under ${MAX_TITLE}, a few words.`)));
		}
		if (goal === '') {
			return $(Err(ApiErr.validationError('The task needs a goal: what the person asked for, in a sentence or two.')));
		}
		if (goal.length > MAX_GOAL) {
			return $(Err(ApiErr.validationError(`The goal is ${goal.length} characters long; keep it under ${MAX_GOAL}, a sentence or two.`)));
		}
		const parentId = parsed.parent?.trim() || null;
		// Only read: making the sub-task takes the parent, and every task above it, up again.
		const parent = parentId === null ? null : $(await readUnfinishedTask(caller.agent, parentId));
		const task = $(await createAgentTask({orgId: caller.agent.orgId, agentId: caller.agent.agentId, ownerUserId: caller.agent.ownerUserId, parentId, title, goal, via: caller.via}));
		if (task !== null) {
			return toResponse(task);
		}
		if (parent === null) {
			return $(Err(ApiErr.internalError(new Error('A task with no parent was not made'))));
		}
		// Only where the parent, or a task above it, was finished since it was read above.
		return $(Err(ApiErr.conflict(finishedAbove(parent))));
	});
}

/**
 * Marks the agent's task `{task}` finished, with `outcome`, what was done or found, where the
 * agent gives one; its sub-tasks still under way are finished with it. One finished already keeps
 * when it was, taking the outcome only where it has none, such as a sub-task finished with its
 * parent. One left open (@proxy/utils/tasks) is taken up again to be finished, unless it was left
 * open more than 20 minutes ago, or a task it is part of was finished without it: it stays left
 * open, `finishedAt` null, and takes the outcome the same way, so an agent back from working
 * elsewhere for long still says what it did.
 */
export function finishAgentTask(caller: AgentCaller, args: unknown): Promise<Result<AgentTask, ApiError>> {
	return Do(async ($) => {
		const {task: taskId, outcome: given} = $(parseSchema(finishTaskBodySchema, args));
		const outcome = given?.trim() || null;
		if (outcome !== null && outcome.length > MAX_OUTCOME) {
			return $(Err(ApiErr.validationError(`The outcome is ${outcome.length} characters long; keep it under ${MAX_OUTCOME}, a sentence or two.`)));
		}
		const task = $(requirePresent($(await markAgentTaskFinished(caller.agent.orgId, caller.agent.agentId, taskId, outcome)), ApiErr.notFound('task', taskId)));
		return toResponse(task);
	});
}

/**
 * The agent's task `taskId` for a call made for it; unknown, or another agent's, is not found. One
 * finished already, or under a task finished, is refused as a conflict, saying to start a new one,
 * so the agent can tell it from any other refusal of the call. The call counts as something
 * done for the task and every task above it, so none is left open while it is worked on, and one
 * left open is taken up again, unless that was more than 20 minutes ago (@proxy/utils/tasks).
 */
export function requireOpenTask(agent: SignedInAgent, taskId: string): Promise<Result<AgentTaskRow, ApiError>> {
	return Do(async ($) => {
		const task = $(await readUnfinishedTask(agent, taskId));
		// False where it was finished since it was read, or, left open, a task above it was.
		if (!$(await touchAgentTask(agent.orgId, agent.agentId, task))) {
			return $(Err(ApiErr.conflict(finishedAbove(task))));
		}
		return task;
	});
}

// The agent's task `taskId`, read: unknown, or another agent's, is not found, and one finished, or
// left open more than 20 minutes ago, a conflict.
function readUnfinishedTask(agent: SignedInAgent, taskId: string): Promise<Result<AgentTaskRow, ApiError>> {
	return Do(async ($) => {
		const task = $(requirePresent($(await getAgentTask(agent.orgId, agent.agentId, taskId)), ApiErr.notFound('task', taskId)));
		if (task.finishedAt !== null) {
			return $(Err(ApiErr.conflict(`Task ${taskId} (${task.title}) is finished. Start a new task for what you are doing now, and give its id as task.`)));
		}
		if (taskEndedLongAgo(task, new Date())) {
			return $(Err(ApiErr.conflict(leftOpenLongAgo(task))));
		}
		return task;
	});
}

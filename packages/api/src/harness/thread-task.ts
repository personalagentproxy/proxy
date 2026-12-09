import {Err, type Result} from 'ts-results-es';

import {type ApiError, ApiErr, Do, requirePresent} from '@proxy/utils';
import {taskEndedLongAgo} from '@proxy/utils/tasks';
import type {ThreadRow} from '@proxy/db/harness';

import {taskFor} from './thread-rules';
import type {HarnessStore} from './store';

/**
 * The task the calls of a chat's agent are made for, or a sub-agent's, as every agent's calls
 * are, so the activity log says which piece of work each request was for. It is the member's, as
 * the chat is, so what its agent did is theirs alone to see. A chat gets one as the first message
 * or alert sets its agent working, which is finished each time its turn ends, and under way again
 * once a message or an alert takes the chat up within 20 minutes, or made anew for what took it up
 * after that (db/harness wakeWith). One left open, as when the agent slept a while, is taken up
 * again by its next call, unless it was left open more than 20 minutes before, as when it slept
 * long (@proxy/utils/tasks); that one, and one finished by pap.finishTask from the agent's login
 * elsewhere while the agent is still at work, is replaced with a new one for the same piece of
 * work, the title and goal the one before had, once the agent makes a call again, since the gate
 * refuses calls for it and the agent starts no task of its own (tool-surface).
 */

/** What a chat's task needs of the store. */
export type ThreadTaskStore = Pick<HarnessStore, 'getAgentTask' | 'createAgentTask' | 'setThreadTask' | 'getJobThread'>;

/** The task of the chat, or the sub-agent, not finished nor left open long ago: the one it has, or a new one in its place. */
export function ensureThreadTask(store: ThreadTaskStore, thread: ThreadRow): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		if (thread.taskId === null) {
			return $(Err(ApiErr.conflict('Nothing set this chat’s agent working, so it has no task to make calls for')));
		}
		const task = $(requirePresent($(await store.getAgentTask(thread.orgId, thread.agentId, thread.taskId)), ApiErr.notFound('task', thread.taskId)));
		if (task.finishedAt === null && !taskEndedLongAgo(task, new Date())) {
			return task.id;
		}
		const work = taskFor(thread, {title: task.title, goal: task.goal});
		// A sub-agent's goes under the task its chat has now, where that can still be taken up;
		// otherwise it stands on its own.
		const parentId = thread.subAgentOfId === null ? null : ($(await store.getJobThread(thread.subAgentOfId))?.taskId ?? null);
		const under = parentId === null ? null : $(await store.createAgentTask({...work, parentId}));
		const made = under ?? $(await store.createAgentTask(work));
		const id = $(requirePresent(made, ApiErr.internalError(new Error('A task with no parent was not made')))).id;
		$(await store.setThreadTask(thread.id, id));
		return id;
	});
}

import {Ok, type Result} from 'ts-results-es';

import {type ApiError, Do} from '@proxy/utils';
import {taskEndedAt} from '@proxy/utils/tasks';
import {getHoldingTask} from '@proxy/db/task';

/**
 * What an agent works on is one task's at a time, as a sandbox is: taken by the first call a task
 * makes on it, kept while that task is under way, and free again once it is finished or left open
 * (@proxy/utils/tasks), so two agents never work on one at once, while coming back to it later is
 * the rule. A sub-task of the task holding it, at any depth, works on it as that task does. A call
 * on one another task holds is refused, each kind of thing saying so in its own words, with the
 * task named, so the agent can make one of its own or wait. A browser profile's tab is held so too,
 * but never taken over: a task opens a tab of its own (browser/sessions.ts).
 */

/** A row held by a task, as a sandbox's and a browser tab's are. */
export type Held = {id: string; orgId: string; heldByTaskId: string | null};

/** Takes the row for `taskId`: where no task holds it, or `takingOver` names the one that did; `Ok(false)` where another took it meanwhile. */
export type TakeHeld = (taskId: string, takingOver: string | null) => Promise<Result<boolean, ApiError>>;

/** What came of taking the row: the task has it; another task just took it; or a task under way has it. */
export type Holding = {kind: 'held'} | {kind: 'taken'} | {kind: 'inUse'; holder: {id: string; title: string}};

// How far up a task's parents are followed for the one holding the row.
const MAX_DEPTH = 8;

// Whether `taskId` is the holder, or a sub-task of it at any depth.
function underHolder(orgId: string, taskId: string, holderId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		let current: string | null = taskId;
		for (let depth = 0; current !== null && depth < MAX_DEPTH; depth++) {
			if (current === holderId) {
				return true;
			}
			const task: {parentId: string | null} | null = $(await getHoldingTask(orgId, current));
			current = task?.parentId ?? null;
		}
		return false;
	});
}

/** Takes the row for the task with `take`, or says who has it. */
export function holdForTask(row: Held, taskId: string, take: TakeHeld, now = new Date()): Promise<Result<Holding, ApiError>> {
	return Do(async ($): Promise<Holding> => {
		if (row.heldByTaskId === taskId) {
			return {kind: 'held'};
		}
		if (row.heldByTaskId === null) {
			return $(await take(taskId, null)) ? {kind: 'held'} : {kind: 'taken'};
		}
		const holder = $(await getHoldingTask(row.orgId, row.heldByTaskId));
		if (holder && taskEndedAt(holder, now) === null) {
			if ($(await underHolder(row.orgId, taskId, holder.id))) {
				return {kind: 'held'};
			}
			return {kind: 'inUse', holder: {id: holder.id, title: holder.title}};
		}
		// The task that had it is done or gone: this one takes over, unless another did just now.
		return $(await take(taskId, row.heldByTaskId)) ? {kind: 'held'} : {kind: 'taken'};
	});
}

/**
 * Whether the row is still the task's: held by it, or by a task above it still under way. Only
 * read, nothing taken, as for a call from inside a sandbox (cli/authenticate.ts).
 */
export function isHeldFor(row: Held, taskId: string, now = new Date()): Promise<Result<boolean, ApiError>> {
	return row.heldByTaskId === null ? Promise.resolve(Ok(false)) : worksFor(row.orgId, row.heldByTaskId, taskId, now);
}

/**
 * Whether what `holderId` holds is `taskId`'s too: it is the holder, or a sub-task of it at any
 * depth while the holder is still under way, as a browser tab's holder is asked about once for
 * all its tabs (browser/sessions.ts).
 */
export function worksFor(orgId: string, holderId: string, taskId: string, now = new Date()): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		if (holderId === taskId) {
			return true;
		}
		const holder = $(await getHoldingTask(orgId, holderId));
		if (!holder || taskEndedAt(holder, now) !== null) {
			return false;
		}
		return $(await underHolder(orgId, taskId, holder.id));
	});
}

/** The task holding the row, where it is still under way, for a list. */
export function holderOf(row: Held, now = new Date()): Promise<Result<{id: string; title: string} | null, ApiError>> {
	return Do(async ($) => {
		if (row.heldByTaskId === null) {
			return null;
		}
		const holder = $(await getHoldingTask(row.orgId, row.heldByTaskId));
		if (!holder || taskEndedAt(holder, now) !== null) {
			return null;
		}
		return {id: holder.id, title: holder.title};
	});
}

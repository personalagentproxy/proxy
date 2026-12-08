import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok} from 'ts-results-es';

import type {SandboxRow} from '@proxy/db/sandbox';

import type {Held} from './lease';

/**
 * One task at a time, by the same rule for a sandbox and a browser profile's tab: the tasks are kept
 * here, each with its parent and when it was active and finished, and taking a row is a function
 * that says whether it was free to take.
 */

const NOW = new Date('2026-11-18T12:00:00Z');

type Task = {id: string; parentId: string | null; title: string; lastActiveAt: Date; finishedAt: Date | null};
const tasks = new Map<string, Task>();

function task(id: string, fields: Partial<Task> = {}): void {
	tasks.set(id, {id, parentId: null, title: `Task ${id}`, lastActiveAt: new Date(NOW.getTime() - 60_000), finishedAt: null, ...fields});
}

mock.module('@proxy/db/task', () => ({getHoldingTask: async (orgId: string, taskId: string) => Ok(orgId === 'org-1' ? (tasks.get(taskId) ?? null) : null)}));

const {holdForTask, holderOf, isHeldFor} = await import('./lease');

const sandbox: SandboxRow = {
	id: 'sandbox-1',
	orgId: 'org-1',
	connectionId: 'sandboxes-1',
	name: 'scratch',
	state: 'running',
	backendId: 'fake',
	backendRef: 'ref-1',
	heldByTaskId: null,
	heldAt: null,
	lastUsedAt: NOW,
	papVersion: null,
	createdAt: NOW,
};

// A browser profile's tab, as browser/sessions.ts asks of one: its row, in its browser's organization.
const tab: Held = {id: 'tab-1', orgId: 'org-1', heldByTaskId: 'task-1'};

// Taking a row: free where it is held by `takingOver` still, as the database's fence is.
function taker(row: {heldByTaskId: string | null}) {
	return mock(async (_taskId: string, takingOver: string | null) => Ok(row.heldByTaskId === takingOver));
}

beforeEach(() => {
	tasks.clear();
	task('task-1');
	task('task-2');
	task('sub-1', {parentId: 'task-1'});
	task('sub-sub-1', {parentId: 'sub-1'});
	task('done', {finishedAt: new Date(NOW.getTime() - 1000)});
	task('left-open', {lastActiveAt: new Date(NOW.getTime() - 21 * 60_000)});
});

describe('holding a sandbox', () => {
	const base = sandbox;

	test('a free one is taken by the first task to ask', async () => {
		const row = {...base, heldByTaskId: null};
		const take = taker(row);
		expect((await holdForTask(row, 'task-1', take, NOW)).unwrap()).toEqual({kind: 'held'});
		expect(take).toHaveBeenCalledWith('task-1', null);
	});

	test('the holder, and its sub-tasks at any depth, use it without taking it again', async () => {
		const row = {...base, heldByTaskId: 'task-1'};
		const take = taker(row);
		for (const taskId of ['task-1', 'sub-1', 'sub-sub-1']) {
			expect((await holdForTask(row, taskId, take, NOW)).unwrap()).toEqual({kind: 'held'});
			expect((await isHeldFor(row, taskId, NOW)).unwrap()).toBe(true);
		}
		expect(take).not.toHaveBeenCalled();
	});

	test('another task is told which task under way has it', async () => {
		const row = {...base, heldByTaskId: 'task-1'};
		expect((await holdForTask(row, 'task-2', taker(row), NOW)).unwrap()).toEqual({kind: 'inUse', holder: {id: 'task-1', title: 'Task task-1'}});
		expect((await isHeldFor(row, 'task-2', NOW)).unwrap()).toBe(false);
		expect((await holderOf(row, NOW)).unwrap()).toEqual({id: 'task-1', title: 'Task task-1'});
	});

	test('one whose holder finished, was left open or is gone is taken over', async () => {
		for (const holder of ['done', 'left-open', 'gone']) {
			const row = {...base, heldByTaskId: holder};
			const take = taker(row);
			expect((await holdForTask(row, 'task-2', take, NOW)).unwrap()).toEqual({kind: 'held'});
			expect(take).toHaveBeenCalledWith('task-2', holder);
			expect((await holderOf(row, NOW)).unwrap()).toBeNull();
		}
	});

	test('one another task took just before is said to be taken', async () => {
		const row = {...base, heldByTaskId: null};
		expect((await holdForTask(row, 'task-1', async () => Ok(false), NOW)).unwrap()).toEqual({kind: 'taken'});
	});

	test('a task of another organization is never its holder', async () => {
		const row = {...base, orgId: 'org-2', heldByTaskId: 'task-1'};
		expect((await isHeldFor(row, 'task-1', NOW)).unwrap()).toBe(true);
		expect((await isHeldFor(row, 'sub-1', NOW)).unwrap()).toBe(false);
	});
});

describe('a browser tab, never taken over', () => {
	test('is its holder’s and its sub-tasks’ at any depth while it is under way', async () => {
		for (const taskId of ['task-1', 'sub-1', 'sub-sub-1']) {
			expect((await isHeldFor(tab, taskId, NOW)).unwrap()).toBe(true);
		}
	});

	test('is no other task’s, nor its holder’s sub-tasks’ once it finished, was left open or is gone, nor any task’s where none holds it', async () => {
		expect((await isHeldFor(tab, 'task-2', NOW)).unwrap()).toBe(false);
		for (const holder of ['done', 'left-open', 'gone']) {
			task(`under-${holder}`, {parentId: holder});
			expect((await isHeldFor({...tab, heldByTaskId: holder}, `under-${holder}`, NOW)).unwrap()).toBe(false);
		}
		expect((await isHeldFor({...tab, heldByTaskId: null}, 'task-1', NOW)).unwrap()).toBe(false);
	});

	test('is never held for a task of another organization', async () => {
		expect((await isHeldFor({...tab, orgId: 'org-2'}, 'sub-1', NOW)).unwrap()).toBe(false);
	});
});

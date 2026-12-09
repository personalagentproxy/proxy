import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import type {Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';

import {db} from '.';
import {
	createBrowserSession,
	createBrowserTab,
	deleteBrowserSession,
	deleteBrowserSessionWithoutTabs,
	deleteBrowserTabs,
	deleteBrowserTabsAsListed,
	getBrowserSession,
	getBrowserTab,
	handBackBrowserTab,
	handOverBrowserTab,
	listBrowserSessionsWithoutTabs,
	listBrowserTabs,
	listBrowserTabsOfFinishedTasks,
	listIdleBrowserTabs,
	touchBrowserTab,
	type BrowserTabRow,
	type RecordedTab,
} from './browser-session';

// A browser profile's browser and its tabs, against the local database: run with it up (`bun run
// dev`) and the environment loaded, `bun --env-file=../../.env test src/browser-session.test.ts`
// from this package. Without DATABASE_URL, as `bun run test` runs, this is skipped. Everything made
// here is one organization's, deleted at the end, with its browsers and their tabs.
const databaseUrl = process.env.DATABASE_URL;

function unwrap<T>(result: Result<T, ApiError>): T {
	if (result.isErr()) {
		throw new Error(JSON.stringify(result.error));
	}
	return result.value;
}

// The tab recorded, where it was.
function recorded(result: Result<RecordedTab, ApiError>): BrowserTabRow {
	const tab = unwrap(result);
	if (typeof tab === 'string') {
		throw new Error(`The tab was not recorded: ${tab}`);
	}
	return tab;
}

describe.skipIf(!databaseUrl)('browser sessions and their tabs, against the database', () => {
	const stamp = `${Date.now()}-${process.pid}`;
	let userId = '';
	let orgId = '';
	let agentId = '';
	let connectionId = '';

	beforeAll(async () => {
		const user = await db.user.create({data: {email: `browser-test-${stamp}@example.test`}});
		userId = user.id;
		const org = await db.organization.create({
			data: {name: 'Browser test', slug: `browser-test-${stamp}`, ownerUserId: userId},
		});
		orgId = org.id;
		const agent = await db.agent.create({
			data: {
				orgId,
				providerId: 'claude',
				name: 'Claude',
				username: `browser-test-${stamp}`,
				passwordHash: '',
			},
		});
		agentId = agent.id;
		const connection = await db.connection.create({
			data: {orgId, integrationId: 'browser', account: 'Browser test', ownerUserId: userId},
		});
		connectionId = connection.id;
	});

	afterAll(async () => {
		if (orgId !== '') {
			await db.organization.delete({where: {id: orgId}});
		}
		if (userId !== '') {
			await db.user.delete({where: {id: userId}});
		}
		await db.$disconnect();
	});

	const task = async (finished: boolean) =>
		(
			await db.agentTask.create({
				data: {
					orgId,
					agentId,
					title: 'Find the last order',
					goal: 'Find the last order',
					via: 'mcp',
					finishedAt: finished ? new Date() : null,
				},
			})
		).id;

	const open = async (id: string) =>
		unwrap(
			await createBrowserSession({
				id,
				orgId,
				connectionId,
				backendId: 'fake',
				backendRef: `ref-${id}`,
			}),
		);

	test('a connection has one browser, however many open one at once, and its tabs go with it', async () => {
		const opened = await Promise.all(['b-1', 'b-2', 'b-3'].map((id) => open(`${stamp}-${id}`)));
		const kept = opened.filter((session) => session !== null);
		expect(kept).toHaveLength(1);
		const session = kept[0]!;
		expect(unwrap(await getBrowserSession(connectionId))?.id).toBe(session.id);

		recorded(
			await createBrowserTab({
				sessionId: session.id,
				targetId: 'T-1',
				heldByTaskId: null,
				openedByUserId: userId,
				controller: 'person',
			}),
		);
		expect(unwrap(await deleteBrowserSessionWithoutTabs(session.id))).toBe(false);
		expect(unwrap(await deleteBrowserSession(session.id))).toBe(true);
		expect(unwrap(await getBrowserSession(connectionId))).toBeNull();
		expect(await db.browserTab.count({where: {sessionId: session.id}})).toBe(0);
		expect(unwrap(await deleteBrowserSession(session.id))).toBe(false);
	});

	test('a tab of the browser is recorded once, however many find it at once, the first opened first', async () => {
		const session = (await open(`${stamp}-tabs`))!;
		const taskId = await task(false);
		const found = await Promise.all(
			Array.from({length: 4}, () =>
				createBrowserTab({
					sessionId: session.id,
					targetId: 'POPUP',
					heldByTaskId: taskId,
					openedByUserId: null,
					controller: 'agent',
				}),
			),
		);
		expect(found.map(unwrap).filter((tab) => typeof tab !== 'string')).toHaveLength(1);
		expect(found.map(unwrap).filter((tab) => tab === 'taken')).toHaveLength(3);
		const other = recorded(
			await createBrowserTab({
				sessionId: session.id,
				targetId: 'OTHER',
				heldByTaskId: null,
				openedByUserId: userId,
				controller: 'person',
			}),
		);
		expect(unwrap(await listBrowserTabs(session.id)).map((tab) => tab.targetId)).toEqual([
			'POPUP',
			'OTHER',
		]);
		expect(unwrap(await getBrowserTab(session.id, other.id))?.targetId).toBe('OTHER');
		expect(unwrap(await getBrowserTab('another-session', other.id))).toBeNull();

		unwrap(await deleteBrowserTabs(unwrap(await listBrowserTabs(session.id)).map((tab) => tab.id)));
		expect(unwrap(await listBrowserTabs(session.id))).toEqual([]);
		expect(unwrap(await deleteBrowserSessionWithoutTabs(session.id))).toBe(true);
	});

	test('a task’s tab is handed over by that task alone, and given back once', async () => {
		const session = (await open(`${stamp}-hand`))!;
		const taskId = await task(false);
		const tab = recorded(
			await createBrowserTab({
				sessionId: session.id,
				targetId: 'T-1',
				heldByTaskId: taskId,
				openedByUserId: null,
				controller: 'agent',
			}),
		);

		expect(unwrap(await handOverBrowserTab(tab.id, 'another-task', 'Sign in.'))).toBe(false);
		expect(unwrap(await handOverBrowserTab(tab.id, taskId, 'Sign in.'))).toBe(true);
		expect(unwrap(await handOverBrowserTab(tab.id, taskId, 'Again.'))).toBe(false);
		expect(unwrap(await getBrowserTab(session.id, tab.id))).toMatchObject({
			controller: 'person',
			reason: 'Sign in.',
			heldByTaskId: taskId,
		});
		expect(unwrap(await handBackBrowserTab(tab.id))).toBe(true);
		expect(unwrap(await handBackBrowserTab(tab.id))).toBe(false);
		expect(unwrap(await getBrowserTab(session.id, tab.id))).toMatchObject({
			controller: 'agent',
			reason: null,
		});
		unwrap(await deleteBrowserSession(session.id));
	});

	test('a member’s own tab says whose it is, and a use of it, as their input in its live view, keeps it from the sweeper', async () => {
		const session = (await open(`${stamp}-touch`))!;
		const mine = recorded(
			await createBrowserTab({
				sessionId: session.id,
				targetId: 'MINE',
				heldByTaskId: null,
				openedByUserId: userId,
				controller: 'person',
			}),
		);
		expect(unwrap(await getBrowserTab(session.id, mine.id))).toMatchObject({
			openedByUserId: userId,
			heldByTaskId: null,
		});
		await db.browserTab.update({
			where: {id: mine.id},
			data: {lastUsedAt: new Date(Date.now() - 31 * 60_000)},
		});
		const idleSince = new Date(Date.now() - 30 * 60_000);
		const listed = unwrap(await listIdleBrowserTabs('person', idleSince, 50)).filter(
			(each) => each.id === mine.id,
		);
		expect(listed).toHaveLength(1);

		unwrap(await touchBrowserTab(mine.id));
		expect(
			unwrap(await listIdleBrowserTabs('person', idleSince, 50)).map((each) => each.id),
		).not.toContain(mine.id);
		expect(unwrap(await deleteBrowserTabsAsListed(listed))).toEqual([]);
		expect(unwrap(await listBrowserTabs(session.id)).map((each) => each.id)).toEqual([mine.id]);
		unwrap(await deleteBrowserSession(session.id));
	});

	test('the sweeper finds tabs left unused, a finished task’s, and browsers with none', async () => {
		const session = (await open(`${stamp}-sweep`))!;
		const finished = await task(true);
		const going = await task(false);
		const tab = (targetId: string, heldByTaskId: string | null) =>
			createBrowserTab({
				sessionId: session.id,
				targetId,
				heldByTaskId,
				openedByUserId: heldByTaskId === null ? userId : null,
				controller: heldByTaskId === null ? 'person' : 'agent',
			});
		const done = recorded(await tab('DONE', finished));
		const under = recorded(await tab('GOING', going));
		const persons = recorded(await tab('MINE', null));
		const later = new Date(Date.now() + 60_000);

		const idle = unwrap(await listIdleBrowserTabs('agent', later, 50)).map((each) => each.id);
		expect(idle).toEqual(expect.arrayContaining([done.id, under.id]));
		expect(idle).not.toContain(persons.id);
		expect(unwrap(await listIdleBrowserTabs('agent', new Date(0), 50))).toEqual([]);
		const ofFinished = unwrap(await listBrowserTabsOfFinishedTasks(50)).map((each) => each.id);
		expect(ofFinished).toContain(done.id);
		expect(ofFinished).not.toContain(under.id);

		const without = unwrap(await listBrowserSessionsWithoutTabs(later, 50)).map((each) => each.id);
		expect(without).not.toContain(session.id);
		unwrap(await handOverBrowserTab(under.id, going, 'Sign in.'));
		const removed = unwrap(await deleteBrowserTabsAsListed([done, under, persons]));
		expect(removed.toSorted()).toEqual([done.id, persons.id].toSorted());
		expect(unwrap(await listBrowserTabs(session.id)).map((each) => each.id)).toEqual([under.id]);
		unwrap(await deleteBrowserTabs([under.id]));
		const now = unwrap(await listBrowserSessionsWithoutTabs(later, 50)).map((each) => each.id);
		expect(now).toContain(session.id);
		unwrap(await deleteBrowserSession(session.id));
	});

	test('a tab is never recorded in a browser removed as its last tab closed, nor the browser removed as one is', async () => {
		for (let round = 0; round < 10; round++) {
			const session = (await open(`${stamp}-race-${round}`))!;
			const [tab, removed] = await Promise.all([
				createBrowserTab({
					sessionId: session.id,
					targetId: 'T-1',
					heldByTaskId: null,
					openedByUserId: userId,
					controller: 'person',
				}),
				deleteBrowserSessionWithoutTabs(session.id),
			]);
			const kept = unwrap(await getBrowserSession(connectionId));
			const tabs = await db.browserTab.count({where: {sessionId: session.id}});
			if (unwrap(removed)) {
				expect(unwrap(tab)).toBe('closed');
				expect({kept, tabs}).toEqual({kept: null, tabs: 0});
				continue;
			}
			expect(unwrap(tab)).toMatchObject({targetId: 'T-1'});
			expect({kept: kept?.id, tabs}).toEqual({kept: session.id, tabs: 1});
			unwrap(await deleteBrowserSession(session.id));
		}
	});
});

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

import {db} from '.';
import {
	listProfilesToSweep,
	profileRows,
	touchBrowserTab,
	withProfileLock,
	type NewBrowserTab,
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

	const rows = () => profileRows(connectionId);
	const open = async (id: string) =>
		unwrap(await rows().startSession({id, orgId, backendId: 'fake', backendRef: `ref-${id}`}));
	const tab = (targetId: string, heldByTaskId: string | null): NewBrowserTab => ({
		targetId,
		heldByTaskId,
		controller: heldByTaskId === null ? 'person' : 'agent',
	});
	const record = async (sessionId: string, ...tabs: NewBrowserTab[]) =>
		unwrap(await rows().recordTabs(sessionId, tabs));

	test('a connection has one browser, and its tabs go with it', async () => {
		const session = await open(`${stamp}-one`);
		expect(
			(
				await rows().startSession({id: `${stamp}-two`, orgId, backendId: 'fake', backendRef: 'ref'})
			).isErr(),
		).toBe(true);
		expect(unwrap(await rows().session())?.id).toBe(session.id);

		await record(session.id, tab('T-1', null));
		unwrap(await rows().endSession(session.id));
		expect(unwrap(await rows().session())).toBeNull();
		expect(await db.browserTab.count({where: {sessionId: session.id}})).toBe(0);
		expect(await record(session.id, tab('T-2', null))).toEqual([]);
	});

	test('a tab is recorded once, however many record it, the first opened first, and found by the connection alone', async () => {
		const session = await open(`${stamp}-tabs`);
		const taskId = await task(false);
		const [popup] = await record(session.id, tab('POPUP', taskId));
		expect(await record(session.id, tab('POPUP', null), tab('OTHER', null))).toEqual([
			popup,
			expect.objectContaining({targetId: 'OTHER', heldByTaskId: null, controller: 'person'}),
		]);
		expect(unwrap(await rows().tabs(session.id)).map((each) => each.targetId)).toEqual([
			'POPUP',
			'OTHER',
		]);
		expect(unwrap(await rows().tab(popup!.id))?.heldByTaskId).toBe(taskId);
		expect(unwrap(await profileRows('another-connection').tab(popup!.id))).toBeNull();

		unwrap(await rows().deleteTabs([popup!.id]));
		expect(unwrap(await rows().tabs(session.id)).map((each) => each.targetId)).toEqual(['OTHER']);
		unwrap(await rows().endSession(session.id));
	});

	test('a task’s tab is handed over by that task alone, and given back once', async () => {
		const session = await open(`${stamp}-hand`);
		const taskId = await task(false);
		const [handed] = await record(session.id, tab('T-1', taskId));

		expect(unwrap(await rows().handOver(handed!.id, 'another-task', 'Sign in.'))).toBe(false);
		expect(unwrap(await rows().handOver(handed!.id, taskId, 'Sign in.'))).toBe(true);
		expect(unwrap(await rows().handOver(handed!.id, taskId, 'Again.'))).toBe(false);
		expect(unwrap(await rows().tab(handed!.id))).toMatchObject({
			controller: 'person',
			reason: 'Sign in.',
			heldByTaskId: taskId,
		});
		expect(unwrap(await rows().handBack(handed!.id))).toBe(true);
		expect(unwrap(await rows().handBack(handed!.id))).toBe(false);
		expect(unwrap(await rows().tab(handed!.id))).toMatchObject({controller: 'agent', reason: null});
		unwrap(await rows().endSession(session.id));
	});

	test('the sweeper finds tabs left unused, a finished task’s, and browsers with none; a use keeps a tab', async () => {
		const session = await open(`${stamp}-sweep`);
		const [done, going, mine] = await record(
			session.id,
			tab('DONE', await task(true)),
			tab('GOING', await task(false)),
			tab('MINE', null),
		);
		const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
		const since = (agents: number, persons: number) => ({
			agentsTab: at(agents),
			personsTab: at(persons),
			emptyBrowser: at(-1),
		});
		// The tabs the sweeper would close, found by deleting them all as it does, put back after.
		const left = async (agents: number, persons: number) => {
			const all = await db.browserTab.findMany({where: {sessionId: session.id}});
			const ids = all.map((each) => each.id);
			const deleted = unwrap(await rows().deleteTabs(ids, since(agents, persons)));
			await db.browserTab.createMany({data: all.filter((each) => deleted.includes(each.id))});
			return deleted.toSorted();
		};
		const listed = async (agents: number, persons: number) =>
			unwrap(await listProfilesToSweep(since(agents, persons), 1000)).includes(connectionId);

		expect(await left(-1, -1)).toEqual([done!.id]);
		expect(await left(1, -1)).toEqual([done!.id, going!.id].toSorted());
		expect(await left(-1, 1)).toEqual([done!.id, mine!.id].toSorted());
		expect(await listed(-1, -1)).toBe(true);

		await db.browserTab.update({where: {id: mine!.id}, data: {lastUsedAt: at(-31)}});
		expect(await left(-60, -30)).toEqual([done!.id, mine!.id].toSorted());
		unwrap(await touchBrowserTab(mine!.id));
		expect(await left(-60, -30)).toEqual([done!.id]);

		expect(unwrap(await rows().deleteTabs([done!.id]))).toEqual([done!.id]);
		expect(await listed(-60, -30)).toBe(false);
		unwrap(await rows().deleteTabs([going!.id, mine!.id]));
		expect(await listed(-60, -30)).toBe(false);
		await db.browserSession.update({where: {id: session.id}, data: {createdAt: at(-2)}});
		expect(await listed(-60, -30)).toBe(true);
		unwrap(await rows().endSession(session.id));
	});

	test('changes to a profile’s browser holding its lease are made one after the other, the lease released however each ends', async () => {
		const done: string[] = [];
		let letFirstGo = () => {};
		const held = new Promise<void>((resolve) => {
			letFirstGo = resolve;
		});
		const first = withProfileLock(connectionId, async (locked) => {
			done.push('first');
			await held;
			unwrap(
				await locked.startSession({
					id: `${stamp}-locked`,
					orgId,
					backendId: 'fake',
					backendRef: 'ref',
				}),
			);
			done.push('first done');
			return Err(ApiErr.conflict('Answered with an error.'));
		});
		const second = withProfileLock(connectionId, async (locked) => {
			done.push('second');
			return Ok(unwrap(await locked.session())?.id ?? null);
		});
		await Bun.sleep(100);
		expect(done).toEqual(['first']);
		letFirstGo();

		expect((await first).isErr()).toBe(true);
		expect(unwrap(await second)).toBe(`${stamp}-locked`);
		expect(done).toEqual(['first', 'first done', 'second']);
		unwrap(await rows().endSession(`${stamp}-locked`));

		const thrown = withProfileLock(connectionId, async () => {
			throw new Error('Thrown.');
		});
		await expect(thrown).rejects.toThrow('Thrown.');
		expect(await db.browserProfileLock.count({where: {connectionId}})).toBe(0);
	});

	test('a change that lets go of the lease sooner lets the next in while it goes on, and its own end then frees nothing of the next’s', async () => {
		const done: string[] = [];
		let letFirstEnd = () => {};
		const ending = new Promise<void>((resolve) => {
			letFirstEnd = resolve;
		});
		const first = withProfileLock(connectionId, async (_locked, release) => {
			done.push('first changed');
			await release();
			await ending;
			done.push('first done');
			return Ok('first');
		});
		await Bun.sleep(50);
		let letSecondEnd = () => {};
		const secondHolds = new Promise<void>((resolve) => {
			letSecondEnd = resolve;
		});
		const second = withProfileLock(connectionId, async () => {
			done.push('second');
			await secondHolds;
			return Ok('second');
		});
		await Bun.sleep(300);
		expect(done).toEqual(['first changed', 'second']);

		letFirstEnd();
		expect(unwrap(await first)).toBe('first');
		expect(await db.browserProfileLock.count({where: {connectionId}})).toBe(1);
		letSecondEnd();
		expect(unwrap(await second)).toBe('second');
		expect(await db.browserProfileLock.count({where: {connectionId}})).toBe(0);
	});

	test('a lease whose holder died is taken once it lapses, not before', async () => {
		const lease = (heldUntil: Date) =>
			db.browserProfileLock.upsert({
				where: {connectionId},
				create: {connectionId, holder: 'gone', heldUntil},
				update: {holder: 'gone', heldUntil},
			});
		await lease(new Date(Date.now() - 1_000));
		expect(unwrap(await withProfileLock(connectionId, async () => Ok('taken')))).toBe('taken');
		expect(await db.browserProfileLock.count({where: {connectionId}})).toBe(0);

		await lease(new Date(Date.now() + 60_000));
		const waiting = withProfileLock(connectionId, async () => Ok('taken'));
		await Bun.sleep(200);
		expect(await db.browserProfileLock.findUnique({where: {connectionId}})).toMatchObject({
			holder: 'gone',
		});
		await db.browserProfileLock.update({
			where: {connectionId},
			data: {heldUntil: new Date(Date.now() - 1_000)},
		});
		expect(unwrap(await waiting)).toBe('taken');
	});
});

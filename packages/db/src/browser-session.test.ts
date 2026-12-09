import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

import {db} from '.';
import {
	createBrowser,
	deleteBrowser,
	getBrowser,
	getProfileCredential,
	getTaskBrowser,
	handBackBrowser,
	handOverBrowser,
	listBrowsers,
	listBrowsersToSweep,
	swapProfileCredential,
	touchBrowser,
	withBrowserLock,
	type BrowserSessionRow,
} from './browser-session';

// A browser profile's browsers, against a database: run with `bun run test:db` from the repository's
// root. Without DATABASE_URL, as `bun run test` runs, this is skipped. Everything made here is one
// organization's, deleted at the end, with its browsers.
const databaseUrl = process.env.DATABASE_URL;

function unwrap<T>(result: Result<T, ApiError>): T {
	if (result.isErr()) {
		throw new Error(JSON.stringify(result.error));
	}
	return result.value;
}

describe.skipIf(!databaseUrl)('browser profiles’ browsers, against the database', () => {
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

	let made = 0;
	const open = async (taskId: string | null): Promise<BrowserSessionRow> => {
		made += 1;
		const id = `${stamp}-${made}`;
		return unwrap(
			await createBrowser({
				id,
				orgId,
				connectionId,
				taskId,
				controller: taskId === null ? 'person' : 'agent',
				backendId: 'fake',
				backendRef: `ref-${id}`,
				targetId: 'T-0',
				synced: 'synced',
			}),
		);
	};
	const close = async (browser: BrowserSessionRow) =>
		unwrap(await deleteBrowser(browser.id, {kind: 'any'}));

	test('a task has one browser of a profile, the person as many as they open, each found by the profile alone', async () => {
		const taskId = await task(false);
		const tasks = await open(taskId);
		await expect(open(taskId)).rejects.toThrow();
		const [first, second] = [await open(null), await open(null)];

		expect(unwrap(await getTaskBrowser(connectionId, taskId))?.id).toBe(tasks.id);
		expect(unwrap(await getTaskBrowser('another-connection', taskId))).toBeNull();
		expect(unwrap(await getBrowser(connectionId, first.id))?.id).toBe(first.id);
		expect(unwrap(await getBrowser('another-connection', first.id))).toBeNull();
		expect(unwrap(await listBrowsers(connectionId)).map((each) => each.id)).toEqual([
			tasks.id,
			first.id,
			second.id,
		]);
		for (const browser of [tasks, first, second]) {
			expect(await close(browser)).toBe(true);
		}
		expect(await close(first)).toBe(false);
	});

	test('a task’s browser is handed over by that task alone, given back once, and closed as the person’s only while it is', async () => {
		const taskId = await task(false);
		const browser = await open(taskId);

		expect(unwrap(await handOverBrowser(browser.id, 'another-task', 'Sign in.'))).toBe(false);
		expect(unwrap(await deleteBrowser(browser.id, {kind: 'person'}))).toBe(false);
		expect(unwrap(await handOverBrowser(browser.id, taskId, 'Sign in.'))).toBe(true);
		expect(unwrap(await handOverBrowser(browser.id, taskId, 'Again.'))).toBe(false);
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({
			controller: 'person',
			reason: 'Sign in.',
			taskId,
		});
		expect(unwrap(await handBackBrowser(browser.id))).toBe(true);
		expect(unwrap(await handBackBrowser(browser.id))).toBe(false);
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({
			controller: 'agent',
			reason: null,
		});
		expect(unwrap(await deleteBrowser(browser.id, {kind: 'person'}))).toBe(false);

		const own = await open(null);
		expect(unwrap(await handBackBrowser(own.id))).toBe(false);
		expect(unwrap(await deleteBrowser(own.id, {kind: 'person'}))).toBe(true);
		await close(browser);
	});

	test('the sweeper finds browsers left unused and a finished task’s, and closes one only while it is still left', async () => {
		const done = await open(await task(true));
		const going = await open(await task(false));
		const mine = await open(null);
		const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
		const since = (agents: number, persons: number) => ({agents: at(agents), persons: at(persons)});
		const listed = async (agents: number, persons: number) =>
			unwrap(await listBrowsersToSweep(since(agents, persons), 1000))
				.filter((each) => each.connectionId === connectionId)
				.map((each) => each.id)
				.toSorted();

		expect(await listed(-1, -1)).toEqual([done.id]);
		expect(await listed(1, -1)).toEqual([done.id, going.id].toSorted());
		expect(await listed(-1, 1)).toEqual([done.id, mine.id].toSorted());

		await db.browserSession.update({where: {id: mine.id}, data: {lastUsedAt: at(-31)}});
		expect(await listed(-60, -30)).toEqual([done.id, mine.id].toSorted());
		unwrap(await touchBrowser(mine.id));
		expect(await listed(-60, -30)).toEqual([done.id]);
		expect(unwrap(await deleteBrowser(mine.id, {kind: 'left', since: since(-60, -30)}))).toBe(
			false,
		);
		expect(unwrap(await deleteBrowser(done.id, {kind: 'left', since: since(-60, -30)}))).toBe(true);

		expect(await listed(-60, -30)).toEqual([]);
		await close(going);
		await close(mine);
	});

	test('the profile’s sign-ins are saved only over what the saver read, so a save in between is never lost', async () => {
		expect(unwrap(await getProfileCredential(connectionId))).toBeNull();
		expect(unwrap(await swapProfileCredential(connectionId, null, 'first'))).toBe(true);
		expect(unwrap(await swapProfileCredential(connectionId, null, 'late'))).toBe(false);
		expect(unwrap(await swapProfileCredential(connectionId, 'first', 'second'))).toBe(true);
		expect(unwrap(await getProfileCredential(connectionId))).toBe('second');
		expect(unwrap(await swapProfileCredential('another-connection', 'second', 'third'))).toBe(
			false,
		);
	});

	test('what holds a lock is done one after the other, the lock released however each ends', async () => {
		const key = `${connectionId}/task-1`;
		const done: string[] = [];
		let letFirstGo = () => {};
		const held = new Promise<void>((resolve) => {
			letFirstGo = resolve;
		});
		const first = withBrowserLock(key, async () => {
			done.push('first');
			await held;
			done.push('first done');
			return Err(ApiErr.conflict('Answered with an error.'));
		});
		const second = withBrowserLock(key, async () => {
			done.push('second');
			return Ok('second');
		});
		const other = withBrowserLock(`${connectionId}/task-2`, async () => Ok('other'));
		expect(unwrap(await other)).toBe('other');
		await Bun.sleep(100);
		expect(done).toEqual(['first']);
		letFirstGo();

		expect((await first).isErr()).toBe(true);
		expect(unwrap(await second)).toBe('second');
		expect(done).toEqual(['first', 'first done', 'second']);

		const thrown = withBrowserLock(key, async () => {
			throw new Error('Thrown.');
		});
		await expect(thrown).rejects.toThrow('Thrown.');
		expect(await db.browserLock.count({where: {key}})).toBe(0);
	});

	test('a lock whose holder died is taken once it lapses, not before', async () => {
		const key = `${connectionId}/task-3`;
		const lock = (heldUntil: Date) =>
			db.browserLock.upsert({
				where: {key},
				create: {key, holder: 'gone', heldUntil},
				update: {holder: 'gone', heldUntil},
			});
		await lock(new Date(Date.now() - 1_000));
		expect(unwrap(await withBrowserLock(key, async () => Ok('taken')))).toBe('taken');
		expect(await db.browserLock.count({where: {key}})).toBe(0);

		await lock(new Date(Date.now() + 60_000));
		const waiting = withBrowserLock(key, async () => Ok('taken'));
		await Bun.sleep(200);
		expect(await db.browserLock.findUnique({where: {key}})).toMatchObject({holder: 'gone'});
		await db.browserLock.update({where: {key}, data: {heldUntil: new Date(Date.now() - 1_000)}});
		expect(unwrap(await waiting)).toBe('taken');
	});
});

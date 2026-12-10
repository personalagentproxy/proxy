import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

import {db} from '.';
import {
	createBrowser,
	deleteBrowser,
	getBrowser,
	getProfileCredential,
	deleteBrowsersAsleepSince,
	handBackBrowser,
	handOverBrowser,
	isRunning,
	listAgentsBrowsers,
	listBrowsers,
	listChatsBrowsers,
	listBrowsersToSleep,
	sleepBrowser,
	setBrowserUnread,
	swapProfileCredential,
	takeBrowser,
	touchBrowser,
	waitOnBrowser,
	wakeBrowser,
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

	const task = async () =>
		(
			await db.agentTask.create({
				data: {
					orgId,
					agentId,
					title: 'Find the last order',
					goal: 'Find the last order',
					via: 'mcp',
				},
			})
		).id;

	let made = 0;
	const open = async (
		agent: {agentId: string; taskId: string} | null,
		threadId: string | null = null,
		inProfile = connectionId,
	): Promise<BrowserSessionRow> => {
		made += 1;
		const id = `${stamp}-${made}`;
		return unwrap(
			await createBrowser({
				id,
				orgId,
				connectionId: inProfile,
				agentId: agent?.agentId ?? null,
				taskId: agent?.taskId ?? null,
				threadId,
				controller: agent === null ? 'person' : 'agent',
				backendId: 'fake',
				backendRef: `ref-${id}`,
				targetId: 'T-0',
				synced: 'synced',
			}),
		);
	};
	const agents = async () => ({agentId, taskId: await task()});
	const close = async (browser: BrowserSessionRow) => unwrap(await deleteBrowser(browser.id, {}));
	const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);

	test('an agent and the person have as many tabs of a profile as they open, each found by the profile alone', async () => {
		const shared = await agents();
		const [first, second] = [await open(shared), await open(shared)];
		const own = await open(null);

		expect(first).toMatchObject({
			agentId,
			taskId: shared.taskId,
			state: 'running',
			url: '',
			title: '',
		});
		expect(isRunning(first)).toBe(true);
		expect(unwrap(await getBrowser(connectionId, first.id))?.id).toBe(first.id);
		expect(unwrap(await getBrowser('another-connection', first.id))).toBeNull();
		expect(unwrap(await listBrowsers(connectionId)).map((each) => each.id)).toEqual([
			first.id,
			second.id,
			own.id,
		]);
		for (const browser of [first, second, own]) {
			expect(await close(browser)).not.toBeNull();
		}
		expect(await close(first)).toBeNull();
	});

	test('an agent’s tab is handed over by that agent alone, given back once, and deleted only as `only` says', async () => {
		const browser = await open(await agents());

		expect(unwrap(await handOverBrowser(browser.id, 'another-agent', 'Sign in.', null))).toBe(
			false,
		);
		expect(unwrap(await deleteBrowser(browser.id, {controller: 'person'}))).toBeNull();
		expect(unwrap(await handOverBrowser(browser.id, agentId, 'Sign in.', 'thread-1'))).toBe(true);
		expect(unwrap(await handOverBrowser(browser.id, agentId, 'Again.', 'thread-2'))).toBe(false);
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({
			controller: 'person',
			reason: 'Sign in.',
			wakeThreadId: 'thread-1',
			agentId,
		});
		expect(unwrap(await handBackBrowser(browser.id))).toEqual({
			reason: 'Sign in.',
			wakeThreadId: 'thread-1',
		});
		expect(unwrap(await handBackBrowser(browser.id))).toBeNull();
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({
			controller: 'agent',
			reason: null,
			wakeThreadId: null,
			unread: true,
		});
		expect(unwrap(await deleteBrowser(browser.id, {controller: 'person'}))).toBeNull();
		expect(unwrap(await deleteBrowser(browser.id, {state: 'asleep'}))).toBeNull();

		const own = await open(null);
		expect(unwrap(await handBackBrowser(own.id))).toBeNull();
		expect(unwrap(await deleteBrowser(own.id, {controller: 'person'}))).toEqual({
			reason: null,
			wakeThreadId: null,
		});
		await close(browser);
	});

	test('a tab handed over and closed says, in the delete itself, what it asked and the thread waiting on it, even one that began waiting since it was read', async () => {
		const browser = await open(await agents());
		unwrap(await handOverBrowser(browser.id, agentId, 'Sign in.', null));
		const read = unwrap(await getBrowser(connectionId, browser.id));
		expect(read?.wakeThreadId).toBeNull();

		expect(unwrap(await waitOnBrowser(browser.id, 'thread-late'))).toBe(true);
		expect(
			unwrap(
				await deleteBrowser(browser.id, {controller: 'person', backendRef: browser.backendRef!}),
			),
		).toEqual({reason: 'Sign in.', wakeThreadId: 'thread-late'});
		expect(unwrap(await getBrowser(connectionId, browser.id))).toBeNull();
	});

	test('an agent’s tab is taken by the person once, asleep or not, with no reason, and given back unread, its clock restarted', async () => {
		const browser = await open(await agents());
		unwrap(await setBrowserUnread(browser.id, false));
		await db.browserSession.update({where: {id: browser.id}, data: {lastUsedAt: at(-3)}});

		expect(unwrap(await takeBrowser(browser.id))).toBe(true);
		expect(unwrap(await takeBrowser(browser.id))).toBe(false);
		const taken = unwrap(await getBrowser(connectionId, browser.id));
		expect(taken).toMatchObject({controller: 'person', reason: null, agentId, unread: false});
		expect(taken!.lastUsedAt > at(-1)).toBe(true);

		await db.browserSession.update({where: {id: browser.id}, data: {lastUsedAt: at(-3)}});
		expect(unwrap(await handBackBrowser(browser.id))).toEqual({reason: null, wakeThreadId: null});
		const back = unwrap(await getBrowser(connectionId, browser.id));
		expect(back).toMatchObject({controller: 'agent', reason: null, unread: true});
		expect(back!.lastUsedAt > at(-1)).toBe(true);

		unwrap(await sleepBrowser(browser.id, {backendRef: `ref-${browser.id}`}, {url: '', title: ''}));
		expect(unwrap(await takeBrowser(browser.id))).toBe(true);
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({
			controller: 'person',
			state: 'asleep',
		});

		const handed = await open(await agents());
		unwrap(await handOverBrowser(handed.id, agentId, 'Sign in.', null));
		expect(unwrap(await takeBrowser(handed.id))).toBe(false);
		expect(unwrap(await getBrowser(connectionId, handed.id))).toMatchObject({reason: 'Sign in.'});

		const own = await open(null);
		expect(unwrap(await takeBrowser(own.id))).toBe(false);
		expect(unwrap(await takeBrowser('no-such-tab'))).toBe(false);
		for (const each of [browser, handed, own]) {
			await close(each);
		}
	});

	test('the thread a tab waits on: the first refused while the person has it, never one handed it over, kept asleep and given back once', async () => {
		const browser = await open(await agents());
		expect(unwrap(await waitOnBrowser(browser.id, 'thread-1'))).toBe(false);

		unwrap(await takeBrowser(browser.id));
		expect(unwrap(await waitOnBrowser(browser.id, 'thread-1'))).toBe(true);
		expect(unwrap(await waitOnBrowser(browser.id, 'thread-1'))).toBe(true);
		expect(unwrap(await waitOnBrowser(browser.id, 'thread-2'))).toBe(false);
		unwrap(await sleepBrowser(browser.id, {backendRef: `ref-${browser.id}`}, {url: '', title: ''}));
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({
			state: 'asleep',
			wakeThreadId: 'thread-1',
		});
		expect(unwrap(await handBackBrowser(browser.id))).toEqual({
			reason: null,
			wakeThreadId: 'thread-1',
		});

		// Taken again, it starts with none waiting.
		await db.browserSession.update({where: {id: browser.id}, data: {wakeThreadId: 'stale'}});
		unwrap(await takeBrowser(browser.id));
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({wakeThreadId: null});

		const handed = await open(await agents());
		unwrap(await handOverBrowser(handed.id, agentId, 'Sign in.', 'thread-1'));
		expect(unwrap(await waitOnBrowser(handed.id, 'thread-2'))).toBe(false);
		expect(unwrap(await getBrowser(connectionId, handed.id))).toMatchObject({
			wakeThreadId: 'thread-1',
		});

		const own = await open(null);
		expect(unwrap(await waitOnBrowser(own.id, 'thread-1'))).toBe(false);
		const [once, twice] = await Promise.all([
			handBackBrowser(handed.id),
			handBackBrowser(handed.id),
		]);
		expect([unwrap(once), unwrap(twice)]).toContainEqual({
			reason: 'Sign in.',
			wakeThreadId: 'thread-1',
		});
		expect([unwrap(once), unwrap(twice)]).toContainEqual(null);
		for (const each of [browser, handed, own]) {
			await close(each);
		}
	});

	test('a tab sleeps once, in the browser it is in alone, at its page, its browser let go, and wakes once, unread and used just then', async () => {
		const browser = await open(await agents());
		const page = {url: 'https://shop.example.com/orders', title: 'Your orders'};

		expect(unwrap(await sleepBrowser(browser.id, {backendRef: 'another-browser'}, page))).toBe(
			false,
		);
		expect(unwrap(await sleepBrowser(browser.id, {backendRef: browser.backendRef!}, page))).toBe(
			true,
		);
		expect(unwrap(await sleepBrowser(browser.id, {backendRef: browser.backendRef!}, page))).toBe(
			false,
		);
		const asleep = unwrap(await getBrowser(connectionId, browser.id));
		expect(asleep).toMatchObject({
			state: 'asleep',
			backendId: null,
			backendRef: null,
			targetId: null,
			...page,
			lastUsedAt: browser.lastUsedAt,
			unread: false,
		});
		expect(isRunning(asleep!)).toBe(false);

		const running = {backendId: 'fake', backendRef: 'ref-again', targetId: 'T-1', synced: 'again'};
		expect(unwrap(await wakeBrowser(browser.id, running))).toBe(true);
		expect(unwrap(await wakeBrowser(browser.id, running))).toBe(false);
		const awake = unwrap(await getBrowser(connectionId, browser.id))!;
		expect(awake).toMatchObject({state: 'running', ...running, ...page, unread: true});
		expect(awake.lastUsedAt.getTime()).toBeGreaterThan(browser.lastUsedAt.getTime());
		unwrap(await setBrowserUnread(browser.id, false));
		expect(unwrap(await getBrowser(connectionId, browser.id))).toMatchObject({unread: false});

		// A close of the browser it was in before takes none it is in now.
		expect(unwrap(await deleteBrowser(browser.id, {backendRef: browser.backendRef!}))).toBeNull();
		expect(unwrap(await deleteBrowser(browser.id, {backendRef: 'ref-again'}))).not.toBeNull();
	});

	test('the sweeper finds running tabs left unused, and puts one to sleep only while it is still left', async () => {
		const left = await open(await agents());
		const used = await open(null);
		const listed = async (minutes: number) =>
			unwrap(await listBrowsersToSleep(at(minutes), 1000))
				.filter((each) => each.connectionId === connectionId)
				.map((each) => each.id)
				.toSorted();

		expect(await listed(-1)).toEqual([]);
		expect(await listed(1)).toEqual([left.id, used.id].toSorted());

		await db.browserSession.updateMany({
			where: {id: {in: [left.id, used.id]}},
			data: {lastUsedAt: at(-6)},
		});
		expect(await listed(-5)).toEqual([left.id, used.id].toSorted());
		unwrap(await touchBrowser(used.id, {url: 'https://bank.example.org/', title: 'Bank'}));
		expect(unwrap(await getBrowser(connectionId, used.id))).toMatchObject({
			url: 'https://bank.example.org/',
			title: 'Bank',
		});
		expect(await listed(-5)).toEqual([left.id]);

		const unused = (browser: BrowserSessionRow) => ({
			backendRef: browser.backendRef!,
			since: at(-5),
		});
		const page = {url: '', title: ''};
		expect(unwrap(await sleepBrowser(used.id, unused(used), page))).toBe(false);
		expect(unwrap(await sleepBrowser(left.id, unused(left), page))).toBe(true);
		expect(await listed(-5)).toEqual([]);
		await close(used);
		await close(left);
	});

	test('an agent’s tabs are found by the agent, of whichever profile, and none of the person’s', async () => {
		const opened = [await open(await agents()), await open(await agents())];
		const own = await open(null);
		expect(
			unwrap(await listAgentsBrowsers(agentId))
				.map((each) => each.id)
				.toSorted(),
		).toEqual(opened.map((each) => each.id).toSorted());
		for (const browser of [...opened, own]) {
			await close(browser);
		}
	});

	test('a chat’s tabs are those its own thread or its sub-agents opened in its member’s profiles, never another chat’s or member’s', async () => {
		const other = await db.user.create({data: {email: `browser-test-other-${stamp}@example.test`}});
		const theirs = await db.connection.create({
			data: {orgId, integrationId: 'browser', account: 'Browser test', ownerUserId: other.id},
		});
		const persona = await db.persona.create({
			data: {orgId, name: 'General', look: '{}', color: 'blue'},
		});
		const thread = (userId: string, subAgentOfId: string | null = null) =>
			db.agentThread.create({data: {orgId, agentId, personaId: persona.id, userId, subAgentOfId}});
		const chat = await thread(userId);
		const [first, second] = [await thread(userId, chat.id), await thread(userId, chat.id)];
		const anotherChat = await thread(userId);
		const othersChat = await thread(other.id);
		const othersSub = await thread(other.id, othersChat.id);

		const byChat = await open(await agents(), chat.id);
		const byFirst = await open(await agents(), first.id);
		const bySecond = await open(await agents(), second.id);
		const elsewhere = await open(await agents(), anotherChat.id);
		const mcp = await open(await agents());
		const own = await open(null);
		// Another member's chat's tab, in their own profile.
		const othersTab = await open(await agents(), othersSub.id, theirs.id);
		// A tab of another member's profile noting this chat's sub-agent, as nothing should, is not shown.
		const stray = await open(await agents(), first.id, theirs.id);

		const listed = async (chatId: string, of: string) =>
			unwrap(await listChatsBrowsers(chatId, of)).map((each) => each.id);
		expect(await listed(chat.id, userId)).toEqual([byChat.id, byFirst.id, bySecond.id]);
		expect(await listed(anotherChat.id, userId)).toEqual([elsewhere.id]);
		expect(await listed(othersChat.id, other.id)).toEqual([othersTab.id]);
		// Asked for by another member, or by a sub-agent's id as though it were a chat, none.
		expect(await listed(chat.id, other.id)).toEqual([]);
		expect(await listed(othersChat.id, userId)).toEqual([]);
		expect(await listed(first.id, userId)).toEqual([]);
		expect(await listed('no-such-chat', userId)).toEqual([]);

		// Closed, it is gone from the chat.
		await close(byFirst);
		expect(await listed(chat.id, userId)).toEqual([byChat.id, bySecond.id]);

		for (const browser of [byChat, bySecond, elsewhere, mcp, own, othersTab, stray]) {
			await close(browser);
		}
		await db.user.delete({where: {id: other.id}});
	});

	test('tabs asleep and unused for long are deleted, the others left', async () => {
		const [old, recent, running] = [await open(null), await open(null), await open(null)];
		for (const browser of [old, recent]) {
			unwrap(
				await sleepBrowser(browser.id, {backendRef: browser.backendRef!}, {url: '', title: ''}),
			);
		}
		await db.browserSession.updateMany({
			where: {id: {in: [old.id, running.id]}},
			data: {lastUsedAt: at(-8 * 24 * 60)},
		});

		expect(unwrap(await deleteBrowsersAsleepSince(at(-7 * 24 * 60)))).toBeGreaterThanOrEqual(1);
		expect(unwrap(await getBrowser(connectionId, old.id))).toBeNull();
		expect(unwrap(await getBrowser(connectionId, recent.id))).not.toBeNull();
		expect(unwrap(await getBrowser(connectionId, running.id))).not.toBeNull();
		await close(recent);
		await close(running);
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

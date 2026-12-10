import {afterAll, beforeAll, describe, expect, test} from 'bun:test';

import {db} from '.';
import {claimCredentialRefresh, endCredentialRefresh} from './connection';

// A claim on a connection's refresh, against a database: run with `bun run test:db` from the
// repository's root. Without DATABASE_URL, as `bun run test` runs, this is skipped.
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('a claim on a connection’s refresh, against the database', () => {
	const stamp = `${Date.now()}-${process.pid}`;
	let userId = '';
	let orgId = '';
	let connectionId = '';

	beforeAll(async () => {
		userId = (
			await db.user.create({data: {email: `refresh-test-${stamp}@example.test`, name: 'Dana'}})
		).id;
		orgId = (
			await db.organization.create({
				data: {name: 'Refresh test', slug: `refresh-test-${stamp}`, ownerUserId: userId},
			})
		).id;
		connectionId = (
			await db.connection.create({
				data: {
					orgId,
					integrationId: 'notion',
					ownerUserId: userId,
					account: 'dana@example.com',
					credential: 'enc:old',
				},
			})
		).id;
	});

	afterAll(async () => {
		if (orgId !== '') {
			await db.organization.delete({where: {id: orgId}});
		}
		if (userId !== '') {
			await db.user.delete({where: {id: userId}});
		}
	});

	// A claim's credential, and the claim itself, which only it lets go.
	async function claim(claimMs = 30_000) {
		return (await claimCredentialRefresh(connectionId, claimMs)).unwrap();
	}

	test('goes to one server at a time, and is let go saving the refreshed credential only over the one claimed', async () => {
		const claims = await Promise.all(Array.from({length: 4}, () => claim()));
		const held = claims.filter((found) => found !== null);
		expect(held.map((found) => found.credential)).toEqual(['enc:old']);

		(
			await endCredentialRefresh(connectionId, held[0]!.until, {
				credential: 'enc:new',
				previous: 'enc:old',
			})
		).unwrap();
		const next = await claim();
		expect(next?.credential).toBe('enc:new');

		// A sign-in made meanwhile isn't undone.
		await db.connection.update({where: {id: connectionId}, data: {credential: 'enc:signed-in'}});
		(
			await endCredentialRefresh(connectionId, next!.until, {
				credential: 'enc:stale',
				previous: 'enc:new',
			})
		).unwrap();
		const last = await claim();
		expect(last?.credential).toBe('enc:signed-in');
		(await endCredentialRefresh(connectionId, last!.until, null)).unwrap();
	});

	test('lapses where the server holding it is gone, and one that lapsed never lets go the claim made after it', async () => {
		const lapsed = await claim(50);
		expect(await claim(50)).toBeNull();
		await Bun.sleep(100);
		const after = await claim();
		expect(after).not.toBeNull();

		(await endCredentialRefresh(connectionId, lapsed!.until, null)).unwrap();
		expect(await claim()).toBeNull();
		(await endCredentialRefresh(connectionId, after!.until, null)).unwrap();
		expect(await claim()).not.toBeNull();
	});

	test('is not found once the connection is gone', async () => {
		const result = await claimCredentialRefresh('no-such-connection', 30_000);
		expect(result.isErr() && result.error.kind).toBe('not_found');
	});
});

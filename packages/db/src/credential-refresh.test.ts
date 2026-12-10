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

	test('goes to one server at a time, and is let go saving the refreshed credential only over the one claimed', async () => {
		const claims = await Promise.all(
			Array.from({length: 4}, () => claimCredentialRefresh(connectionId, 30_000)),
		);
		expect(claims.map((claim) => claim.unwrap())).toContainEqual({credential: 'enc:old'});
		expect(claims.filter((claim) => claim.unwrap() !== null)).toHaveLength(1);

		(
			await endCredentialRefresh(connectionId, {credential: 'enc:new', previous: 'enc:old'})
		).unwrap();
		expect((await claimCredentialRefresh(connectionId, 30_000)).unwrap()).toEqual({
			credential: 'enc:new',
		});

		// A sign-in made meanwhile isn't undone.
		await db.connection.update({where: {id: connectionId}, data: {credential: 'enc:signed-in'}});
		(
			await endCredentialRefresh(connectionId, {credential: 'enc:stale', previous: 'enc:new'})
		).unwrap();
		expect((await claimCredentialRefresh(connectionId, 30_000)).unwrap()).toEqual({
			credential: 'enc:signed-in',
		});
		(await endCredentialRefresh(connectionId, null)).unwrap();
	});

	test('lapses where the server holding it is gone', async () => {
		expect((await claimCredentialRefresh(connectionId, 50)).unwrap()).not.toBeNull();
		expect((await claimCredentialRefresh(connectionId, 50)).unwrap()).toBeNull();
		await Bun.sleep(100);
		expect((await claimCredentialRefresh(connectionId, 30_000)).unwrap()).not.toBeNull();
		(await endCredentialRefresh(connectionId, null)).unwrap();
	});
});

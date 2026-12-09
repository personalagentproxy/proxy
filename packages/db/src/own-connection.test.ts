import {afterAll, beforeAll, describe, expect, test} from 'bun:test';

import {db} from '.';
import {createMissingOwnConnection} from './own-connection';

// A member's own built-in connection made where they have none, against the local database: run
// with it up (`bun run dev`) and the environment loaded, `bun --env-file=../../.env test
// src/own-connection.test.ts` from this package. Without DATABASE_URL, as `bun run test` runs,
// this is skipped. Everything made here is one organization's, deleted at the end. The local
// database (PGlite) answers one connection at a time, so there those asking at once never overlap:
// only a Postgres of its own, with a pool wider than one, puts the lock to the test.
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('a member’s own connection, against the database', () => {
	const stamp = `${Date.now()}-${process.pid}`;
	let userId = '';
	let orgId = '';

	beforeAll(async () => {
		const user = await db.user.create({
			data: {email: `own-test-${stamp}@example.test`, name: 'Dana'},
		});
		userId = user.id;
		const org = await db.organization.create({
			data: {name: 'Own test', slug: `own-test-${stamp}`, ownerUserId: userId},
		});
		orgId = org.id;
	});

	afterAll(async () => {
		if (orgId !== '') {
			await db.organization.delete({where: {id: orgId}});
		}
		if (userId !== '') {
			await db.user.delete({where: {id: userId}});
		}
	});

	// The member's own browser profiles: those with no name of their own.
	const own = () =>
		db.connection.findMany({
			where: {orgId, integrationId: 'browser', ownerUserId: userId, name: null},
			select: {account: true, defaults: {select: {actionId: true}}},
		});

	test('is made once however many ask at once, called by the organization’s name, with its defaults', async () => {
		const made = await Promise.all(
			Array.from({length: 8}, () =>
				createMissingOwnConnection({
					orgId,
					userId,
					integrationId: 'browser',
					defaults: ['read', 'act'],
				}),
			),
		);

		expect(made.every((result) => result.isOk())).toBe(true);
		const rows = await own();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.account).toBe('Own test');
		expect(rows[0]?.defaults.map((row) => row.actionId).sort()).toEqual(['act', 'read']);
	});

	test('is made beside one the member made and named, which is not their own', async () => {
		await db.connection.deleteMany({where: {orgId, integrationId: 'browser'}});
		await db.connection.create({
			data: {
				orgId,
				integrationId: 'browser',
				ownerUserId: userId,
				account: 'Own test',
				name: 'Shopping',
			},
		});

		(
			await createMissingOwnConnection({orgId, userId, integrationId: 'browser', defaults: []})
		).unwrap();
		expect(await own()).toHaveLength(1);
		expect(await db.connection.count({where: {orgId, integrationId: 'browser'}})).toBe(2);
	});
});

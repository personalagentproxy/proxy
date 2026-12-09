import type {Result} from 'ts-results-es';

import {type ApiError, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * The member's own built-in connection of an integration in an organization, one with no name of
 * its own, made where they have none, with `defaults` and called by the organization's name, as
 * their vault is: their Sandboxes, their browser profile, each made the first time it could be
 * used. Made once however many ask at once: each asks one after the other, holding a lock on a key
 * made of the organization, the member and the integration until its transaction ends, as there is
 * no row yet to take, so a later one finds what an earlier one made. One a member made beside it,
 * named, is not their own.
 */
export async function createMissingOwnConnection(data: {
	orgId: string;
	userId: string;
	integrationId: string;
	defaults: string[];
}): Promise<Result<void, ApiError>> {
	const {orgId, userId, integrationId, defaults} = data;
	return wrapDb(() =>
		db.$transaction(async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`own-connection:${orgId}:${userId}:${integrationId}`}::text, 0))`;
			const org = await tx.organization.findUnique({where: {id: orgId}, select: {name: true}});
			if (!org) {
				return;
			}
			const found = await tx.connection.findFirst({
				where: {orgId, integrationId, ownerUserId: userId, name: null},
				select: {id: true},
			});
			if (found) {
				return;
			}
			await tx.connection.create({
				data: {
					orgId,
					ownerUserId: userId,
					integrationId,
					account: org.name,
					defaults: {create: defaults.map((actionId) => ({actionId}))},
				},
			});
		}),
	);
}

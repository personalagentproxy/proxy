import type {Result} from 'ts-results-es';

import {type ApiError, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * A member's Chat as a connection of theirs (`@proxy/integrations` chat): what its records'
 * addresses are made of. The alerts are read as the Alerts page reads them (alerts.ts
 * listMemberAlerts).
 */

/** The organization's slug, which every address in it begins with; null for no such organization. */
export async function getOrgSlug(orgId: string): Promise<Result<string | null, ApiError>> {
	return (
		await wrapDb(() => db.organization.findUnique({where: {id: orgId}, select: {slug: true}}))
	).map((org) => org?.slug ?? null);
}

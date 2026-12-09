import type {Result} from 'ts-results-es';

import {type ApiError, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * A member's Chat as a connection of theirs (`@proxy/integrations` chat): the connection itself,
 * and their threads across every persona, as a list of them is read. One thread whole is read as
 * the Chat page reads it (harness.ts getMemberThread), and the alerts as the Alerts page does
 * (alerts.ts listMemberAlerts).
 */

/**
 * One of the member's threads as a list of them has it: whose it is with, and when the last entry
 * of it the member sees came.
 */
export type MemberThreadRow = {
	id: string;
	personaId: string;
	personaName: string;
	title: string | null;
	createdAt: Date;
	last: {createdAt: Date} | null;
};

/**
 * The member's threads in the organization, with every persona, the one opened last first, `take`
 * of them from the `skip`th: those whose title has `search`, in any case, where given. Each is read
 * by its own row and its last entry, not by what was said in it, so a long list is not read whole.
 * With the organization's slug, for their addresses; null for no such organization.
 */
export async function listMemberThreads(
	orgId: string,
	userId: string,
	query: {search: string | null; skip: number; take: number},
): Promise<Result<{orgSlug: string; threads: MemberThreadRow[]} | null, ApiError>> {
	const {search, skip, take} = query;
	const has = search === null ? null : {contains: search, mode: 'insensitive' as const};
	return wrapDb(async () => {
		const org = await db.organization.findUnique({where: {id: orgId}, select: {slug: true}});
		if (!org) {
			return null;
		}
		const threads = await db.agentThread.findMany({
			where: {
				orgId,
				userId,
				parentThreadId: {not: null},
				subAgentOfId: null,
				...(has === null ? {} : {title: has}),
			},
			select: {
				id: true,
				personaId: true,
				title: true,
				createdAt: true,
				persona: {select: {name: true}},
				// What the member said, an event that came, or what the agent answered in words: the
				// last of them is the last thing the thread shows.
				entries: {
					where: {OR: [{kind: {in: ['person', 'event']}}, {kind: 'assistant', text: {not: ''}}]},
					orderBy: [{pending: 'desc'}, {seq: 'desc'}],
					take: 1,
					select: {createdAt: true},
				},
			},
			orderBy: [{createdAt: 'desc'}, {id: 'desc'}],
			skip,
			take,
		});
		return {
			orgSlug: org.slug,
			threads: threads.map(({persona, entries, ...thread}) => ({
				...thread,
				personaName: persona.name,
				last: entries[0] ?? null,
			})),
		};
	});
}

/** What a thread's address is made of beside its id: the organization's slug, and its persona's name, which says whose it is with; null where either is gone. */
export async function getThreadPlace(
	orgId: string,
	personaId: string,
): Promise<Result<{orgSlug: string; personaName: string} | null, ApiError>> {
	return wrapDb(async () => {
		const persona = await db.persona.findFirst({
			where: {id: personaId, orgId},
			select: {name: true, org: {select: {slug: true}}},
		});
		return persona ? {orgSlug: persona.org.slug, personaName: persona.name} : null;
	});
}

/** The organization's slug, which every address in it begins with; null for no such organization. */
export async function getOrgSlug(orgId: string): Promise<Result<string | null, ApiError>> {
	return (
		await wrapDb(() => db.organization.findUnique({where: {id: orgId}, select: {slug: true}}))
	).map((org) => org?.slug ?? null);
}

import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';
import {ATTACHMENT_MARK, callArguments, personMessageArgs, SEND_TO_PERSON_TOOL} from '@proxy/utils/harness';
import {deleteAlert, listMemberAlerts, type MemberAlertRow} from '@proxy/db/alerts';
import {getOrgSlug, getThreadPlace, listMemberThreads, type MemberThreadRow} from '@proxy/db/chat';
import {type ChatThreadRow, getMemberThread} from '@proxy/db/harness';

import {alertComes} from '../../harness/alerts';
import {SHOWN_CALLS} from '../../harness/thread-rules';
import {requireAppUrl} from '../../oauth/oauth-config';
import {requireFirstPage, type DataRecord, type ListQuery, type RecordStore, type RecordTarget} from '../../records/connector';

/**
 * Chat's collections: a member's own threads with their agents, whichever persona each is with,
 * and the alerts set in them, read as the Chat page and the Alerts page read them. The member is
 * the connection's, so the records are theirs whoever reads them through it. A thread in a list
 * is its row: its title, whom it is with and when something was last said in it; opened, it
 * carries what was said in it too, as the member sees it. Its url is its page
 * in Chat, which is where the person goes on with it: nothing here writes to a thread.
 */

// How many threads a page of the list holds.
const PAGE_SIZE = 50;

// The member whose Chat the connection is.
function memberOf(target: RecordTarget): {orgId: string; userId: string} {
	return {orgId: target.connection.orgId, userId: target.connection.ownerUserId};
}

// A thread's page in Chat.
function threadUrl(appUrl: string, orgSlug: string, personaId: string, threadId: string): string {
	return `${appUrl}/${orgSlug}/chat/${personaId}/threads/${threadId}`;
}

// Where a list goes on from: the page a list before it pointed at, a count of threads.
function pageStart(page: string | null): Result<number, ApiError> {
	if (page === null) {
		return Ok(0);
	}
	const start = Number(page);
	if (!Number.isInteger(start) || start <= 0) {
		return Err(ApiErr.validationError('That page is not one a list gave'));
	}
	return Ok(start);
}

/**
 * What the member sees of the thread, each a line by who said it: what they said, with the names
 * of the files they attached; an alert that came into it; what the agent answered, and what it told
 * them as it went.
 */
function threadLines(thread: ChatThreadRow): string[] {
	return thread.entries.flatMap((entry) => {
		if (entry.kind === 'person') {
			const files = thread.attachments.filter((attachment) => attachment.entryId === entry.id).map((attachment) => attachment.name);
			const text = entry.text.replaceAll(ATTACHMENT_MARK, ' ').trim();
			return [`Person: ${text}${files.length === 0 ? '' : ` [attached: ${files.join(', ')}]`}`];
		}
		if (entry.kind === 'event') {
			return [`Alert: ${entry.text}`];
		}
		if (entry.kind !== 'assistant') {
			return [];
		}
		const said = entry.text === '' ? [] : [`${entry.isError ? 'Agent (failed)' : 'Agent'}: ${entry.text}`];
		const told = (entry.toolCalls ?? []).flatMap((call) => {
			const message = call.name === SEND_TO_PERSON_TOOL ? personMessageArgs(callArguments(call)) : null;
			return message ? [`Agent: ${message.text}`] : [];
		});
		return [...said, ...told];
	});
}

function threadRecord(thread: MemberThreadRow, messages: string, url: string): DataRecord {
	const lastAt = (thread.last?.createdAt ?? thread.createdAt).toISOString();
	return {
		id: thread.id,
		values: {title: thread.title ?? '', agent: thread.personaName, lastMessageAt: lastAt, messages},
		updatedAt: lastAt,
		url,
	};
}

export const threadsConnector = {
	list: (target, query: ListQuery) =>
		Do(async ($) => {
			const appUrl = $(requireAppUrl());
			const start = $(pageStart(query.page));
			const listed = $(
				await listMemberThreads(memberOf(target).orgId, memberOf(target).userId, {
					search: query.search,
					skip: start,
					take: PAGE_SIZE + 1,
				}),
			);
			const threads = listed?.threads ?? [];
			return {
				// What was said in each is read by opening it.
				records: threads.slice(0, PAGE_SIZE).map((thread) => threadRecord(thread, '', threadUrl(appUrl, listed?.orgSlug ?? '', thread.personaId, thread.id))),
				nextPage: threads.length > PAGE_SIZE ? String(start + PAGE_SIZE) : null,
			};
		}),
	get: (target, recordId) =>
		Do(async ($) => {
			const appUrl = $(requireAppUrl());
			const missing = ApiErr.notFound('record', recordId);
			const thread = $(requirePresent($(await getMemberThread(memberOf(target), recordId, SHOWN_CALLS)), missing));
			const place = $(requirePresent($(await getThreadPlace(thread.orgId, thread.personaId)), missing));
			const row: MemberThreadRow = {...thread, personaName: place.personaName, last: thread.entries.at(-1) ?? null};
			return threadRecord(row, threadLines(thread).join('\n\n'), threadUrl(appUrl, place.orgSlug, thread.personaId, thread.id));
		}),
} satisfies RecordStore;

function alertRecord(alert: MemberAlertRow, url: string): DataRecord {
	return {
		id: alert.id,
		values: {title: alert.title, comes: alertComes(alert), note: alert.brief, thread: alert.thread?.title ?? 'A new thread each time', agent: alert.persona.name},
		updatedAt: alert.createdAt.toISOString(),
		url,
	};
}

// The member's alerts as records, each with the page of the thread it comes to, or, one that opens
// a new thread each time, of the thread it was set in, or of the chat once that is gone.
function alertRecords(target: RecordTarget): Promise<Result<DataRecord[], ApiError>> {
	return Do(async ($) => {
		const appUrl = $(requireAppUrl());
		const {orgId, userId} = memberOf(target);
		const alerts = $(await listMemberAlerts(orgId, userId));
		const orgSlug = alerts.length === 0 ? '' : ($(await getOrgSlug(orgId)) ?? '');
		return alerts.map((alert) => {
			const thread = alert.thread ?? alert.setIn;
			const url = thread === null ? `${appUrl}/${orgSlug}/chat/${alert.persona.id}` : threadUrl(appUrl, orgSlug, alert.persona.id, thread.id);
			return alertRecord(alert, url);
		});
	});
}

export const alertsConnector = {
	// Few enough to list on one page.
	list: (target, query: ListQuery) =>
		Do(async ($) => {
			$(requireFirstPage(query));
			return {records: $(await alertRecords(target)), nextPage: null};
		}),
	get: (target, recordId) =>
		Do(async ($) => {
			const found = $(await alertRecords(target)).find((record) => record.id === recordId);
			return $(requirePresent(found, ApiErr.notFound('record', recordId)));
		}),
	remove: (target, recordId) =>
		Do(async ($) => {
			if (!$(await deleteAlert(recordId, memberOf(target)))) {
				return $(Err(ApiErr.notFound('record', recordId)));
			}
		}),
} satisfies RecordStore;

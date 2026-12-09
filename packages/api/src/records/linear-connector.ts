import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do} from '@proxy/utils';

import {
	isLinearCursor,
	ISSUE_FIELDS,
	LINEAR,
	LIST_FIELDS,
	parseIssueIdentifier,
	parseLinearComments,
	parseLinearIssue,
	parseLinearIssues,
	type LinearComment,
	type LinearIssue,
} from '../connections/linear/linear-mcp';
import {callMcpToolFor} from '../connections/mcp/mcp-session';
import {type Change, type Changes, type DataRecord, type ListQuery, MAX_CHANGES, type RecordPage, type RecordStore, type RecordTarget, type RecordValues} from './connector';

/**
 * A Linear workspace's issues as the person's own pages list and open them, as the Ask widget
 * does, fetched live from Linear's MCP server as the person who signed in, by their identifier,
 * `ENG-123`. A list is the issues updated last first, 50 to a page with Linear's cursor, narrowed
 * to a type of status and searched in titles and descriptions. An issue opens with its comments,
 * oldest first, the latest 250 of them. Agents use Linear's own tools instead (the catalog's
 * `LINEAR_TOOLS`).
 *
 * What is new for a watch on the workspace is the issues updated since the last look, read off
 * the first page of the list, which is the issues updated last: a look is one request.
 */

const PAGE_SIZE = 50;
const COMMENT_LIMIT = 250;

function callLinear(target: RecordTarget, name: string, args: Record<string, unknown>): Promise<Result<string, ApiError>> {
	return callMcpToolFor(LINEAR, target.connection, name, args);
}

function summaryValues(issue: LinearIssue): RecordValues {
	return {title: issue.title, team: issue.team, status: issue.status, statusType: issue.statusType, assignee: issue.assignee, updated: issue.updatedAt};
}

function issueValues(issue: LinearIssue): RecordValues {
	return {
		...summaryValues(issue),
		priority: issue.priority,
		project: issue.project,
		labels: issue.labels.join(', '),
		dueDate: issue.dueDate,
		createdBy: issue.createdBy,
		description: issue.description,
	};
}

function toRecord(issue: LinearIssue, values: RecordValues): DataRecord {
	return {id: issue.id, values, updatedAt: issue.updatedAt, ...(issue.url ? {url: issue.url} : {})};
}

// "Sam Lee · 2026-10-08 08:16 UTC", a reply's marked, then what an inline comment quotes and what was written.
function commentText(comment: LinearComment): string {
	const when = comment.createdAt.slice(0, 16).replace('T', ' ');
	const heading = `${comment.reply ? 'Reply from ' : ''}${comment.author} · ${when} UTC`;
	const quote = comment.quote ? `${comment.quote.replace(/^/gm, '> ')}\n\n` : '';
	return `${heading}\n${quote}${comment.body}`;
}

function commentsText(comments: LinearComment[], more: boolean): string {
	const text = comments.map(commentText).join('\n\n---\n\n');
	return more ? `Older comments are left out.\n\n---\n\n${text}` : text;
}

function notFoundAs(recordId: string) {
	return (error: ApiError): ApiError => (error.kind === 'not_found' ? ApiErr.notFound('record', recordId) : error);
}

function fetchIssue(target: RecordTarget, recordId: string): Promise<Result<LinearIssue, ApiError>> {
	return Do(async ($) => {
		const id = parseIssueIdentifier(recordId);
		if (!id) {
			return $(Err(ApiErr.notFound('record', recordId)));
		}
		const text = $((await callLinear(target, 'get_issue', {id, fields: ISSUE_FIELDS})).mapErr(notFoundAs(recordId)));
		return $(parseLinearIssue(text));
	});
}

function getIssue(target: RecordTarget, recordId: string): Promise<Result<DataRecord, ApiError>> {
	return Do(async ($) => {
		const issue = $(await fetchIssue(target, recordId));
		const text = $(await callLinear(target, 'list_comments', {issueId: issue.id, orderBy: 'createdAt', limit: COMMENT_LIMIT}));
		const {comments, more} = $(parseLinearComments(text));
		return toRecord(issue, {...issueValues(issue), comments: commentsText(comments, more)});
	});
}

function list(target: RecordTarget, query: ListQuery): Promise<Result<RecordPage, ApiError>> {
	return Do(async ($) => {
		if (query.page !== null && !isLinearCursor(query.page)) {
			return $(Err(ApiErr.validationError('Not a page of Linear issues')));
		}
		const text = $(
			await callLinear(target, 'list_issues', {
				limit: PAGE_SIZE,
				orderBy: 'updatedAt',
				fields: LIST_FIELDS,
				...(query.page ? {cursor: query.page} : {}),
				...(query.search ? {query: query.search} : {}),
				...(query.filter ? {state: query.filter.toLowerCase()} : {}),
			}),
		);
		const page = $(parseLinearIssues(text));
		return {records: page.issues.map((issue) => toRecord(issue, summaryValues(issue))), nextPage: page.nextCursor};
	});
}

function toChange(issue: LinearIssue): Change {
	return {
		id: issue.id,
		title: issue.title,
		url: issue.url || null,
		summary: [issue.team, issue.status, issue.assignee ? `assigned to ${issue.assignee}` : ''].filter((part) => part !== '').join(' · '),
	};
}

// The issues updated since the last look, among the `MAX_CHANGES` updated last; the cursor is the
// latest update seen. The first look takes only the time.
const issuesChanges: Changes = (target, cursor, now) =>
	Do(async ($) => {
		if (cursor === null) {
			return {items: [], cursor: now.toISOString()};
		}
		const text = $(await callLinear(target, 'list_issues', {limit: MAX_CHANGES, orderBy: 'updatedAt', fields: LIST_FIELDS}));
		const changed = $(parseLinearIssues(text)).issues.filter((issue) => issue.updatedAt !== '' && issue.updatedAt > cursor);
		const latest =
			changed
				.map((issue) => issue.updatedAt)
				.sort()
				.at(-1) ?? cursor;
		return {items: changed.map(toChange), cursor: latest};
	});

export const linearConnector = {
	list,
	changes: issuesChanges,
	get: getIssue,
} satisfies RecordStore;

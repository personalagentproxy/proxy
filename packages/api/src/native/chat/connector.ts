import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';
import {deleteAlert, listMemberAlerts, type MemberAlertRow} from '@proxy/db/alerts';
import {getOrgSlug} from '@proxy/db/chat';

import {alertComes} from '../../harness/alerts';
import {requireAppUrl} from '../../oauth/oauth-config';
import {requireFirstPage, type DataRecord, type ListQuery, type RecordStore, type RecordTarget} from '../../records/connector';

/**
 * Chat's collection: the alerts the member's agents set in their chats on the Chat page, read as
 * the Alerts page reads them, and cancelled. The member is the connection's, so the records are
 * theirs whoever reads them through it. Each alert's url is the chat it comes to, which is where
 * the person goes on with it.
 */

// The member whose Chat the connection is.
function memberOf(target: RecordTarget): {orgId: string; userId: string} {
	return {orgId: target.connection.orgId, userId: target.connection.ownerUserId};
}

// A chat's page in Chat, by its persona.
function chatUrl(appUrl: string, orgSlug: string, personaId: string): string {
	return `${appUrl}/${orgSlug}/chat/${personaId}`;
}

function alertRecord(alert: MemberAlertRow, url: string): DataRecord {
	return {
		id: alert.id,
		values: {title: alert.title, comes: alertComes(alert), note: alert.brief, agent: alert.persona.name},
		updatedAt: alert.createdAt.toISOString(),
		url,
	};
}

// The member's alerts as records, each with the page of the chat it comes to.
function alertRecords(target: RecordTarget): Promise<Result<DataRecord[], ApiError>> {
	return Do(async ($) => {
		const appUrl = $(requireAppUrl());
		const {orgId, userId} = memberOf(target);
		const alerts = $(await listMemberAlerts(orgId, userId));
		const orgSlug = alerts.length === 0 ? '' : ($(await getOrgSlug(orgId)) ?? '');
		return alerts.map((alert) => alertRecord(alert, chatUrl(appUrl, orgSlug, alert.persona.id)));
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

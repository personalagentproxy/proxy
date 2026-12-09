import type {Result} from 'ts-results-es';

import {type ApiError, Do} from '@proxy/utils';
import {
	deleteBrowserTabs,
	listBrowserSessionsByIds,
	listBrowserSessionsWithoutTabs,
	listBrowserTabsOfFinishedTasks,
	listIdleBrowserTabs,
	type BrowserSessionRow,
	type BrowserTabRow,
} from '@proxy/db/browser-session';
import {getConnectionWithCredentialById} from '@proxy/db/connection';

import {browserBackend} from '../../backends/backends';
import {log, serializeError} from '../../observability/log';
import {closeLeftTabs} from './sessions';

/**
 * Closes the tabs left unused, a few at a time every minute, and the browsers left with none, so
 * one walked away from stops costing a browser: a task's tab after 5 minutes, or once its task is
 * finished, since a finished task's tabs are never taken up again; a member's own, or one handed
 * over, after half an hour without use, input in its live view counting; each saving what the browser holds first, as every close
 * does, and closing the browser once it has no tabs left. A browser with no tabs at all, as one
 * whose first tab was never opened, is saved and closed after a minute. Each api instance sweeps;
 * two closing one tab or browser at once is harmless, the second finding it gone.
 */

const SWEEP_MS = 60_000;
const AGENT_IDLE_MS = 5 * 60_000;
const PERSON_IDLE_MS = 30 * 60_000;
// How long a browser is left with no tabs, as one just started for a tab not yet recorded.
const EMPTY_MS = 60_000;
const BATCH = 20;

// The tabs listed by `list`, none where they can't be, which is logged.
async function listed(list: Promise<Result<BrowserTabRow[], ApiError>>): Promise<BrowserTabRow[]> {
	const tabs = await list;
	if (tabs.isErr()) {
		log.error('The browser sweeper could not list tabs', serializeError(tabs.error));
		return [];
	}
	return tabs.value;
}

// The browser's left tabs closed, saving what it holds; a browser whose connection is gone, just closed.
function closeLeft(session: BrowserSessionRow, left: BrowserTabRow[]): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const connection = $(await getConnectionWithCredentialById(session.connectionId));
		$(await closeLeftTabs(session, connection, left));
	});
}

async function closeEach(sessions: BrowserSessionRow[], left: BrowserTabRow[]): Promise<void> {
	for (const session of sessions) {
		const closed = await closeLeft(
			session,
			left.filter((tab) => tab.sessionId === session.id),
		);
		if (closed.isErr()) {
			log.warn('A browser’s tabs could not be closed', {sessionId: session.id, ...serializeError(closed.error)});
		}
	}
}

// The tabs left, closed browser by browser; the rows of tabs whose browser has none any more just go.
async function sweepTabs(now: Date): Promise<void> {
	const left = [
		...(await listed(listIdleBrowserTabs('agent', new Date(now.getTime() - AGENT_IDLE_MS), BATCH))),
		...(await listed(listBrowserTabsOfFinishedTasks(BATCH))),
		...(await listed(listIdleBrowserTabs('person', new Date(now.getTime() - PERSON_IDLE_MS), BATCH))),
	];
	if (left.length === 0) {
		return;
	}
	const sessions = await listBrowserSessionsByIds([...new Set(left.map((tab) => tab.sessionId))]);
	if (sessions.isErr()) {
		log.error('The browser sweeper could not list browsers', serializeError(sessions.error));
		return;
	}
	const orphans = left.filter((tab) => !sessions.value.some((session) => session.id === tab.sessionId));
	if (orphans.length > 0) {
		await deleteBrowserTabs(orphans.map((tab) => tab.id));
	}
	await closeEach(sessions.value, left);
}

export async function sweepIdleBrowsers(now = new Date()): Promise<void> {
	await sweepTabs(now);
	const empty = await listBrowserSessionsWithoutTabs(new Date(now.getTime() - EMPTY_MS), BATCH);
	if (empty.isErr()) {
		log.error('The browser sweeper could not list browsers', serializeError(empty.error));
		return;
	}
	await closeEach(empty.value, []);
}

/** Starts the sweeper, where the server has a browser backend. */
export async function startBrowserSweeper(): Promise<void> {
	if ((await browserBackend()) === null) {
		return;
	}
	setInterval(() => void sweepIdleBrowsers(), SWEEP_MS).unref();
}

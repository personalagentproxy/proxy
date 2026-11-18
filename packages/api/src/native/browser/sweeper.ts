import type {Result} from 'ts-results-es';

import {type ApiError, Do} from '@proxy/utils';
import {listIdleBrowserSessions, type BrowserSessionRow} from '@proxy/db/browser-session';
import {getConnectionWithCredentialById} from '@proxy/db/connection';

import {browserBackend} from '../../backends/backends';
import {log, serializeError} from '../../observability/log';
import {closeBrowserSession, saveAndClose} from './sessions';

/**
 * Closes the browsers left unused, a few at a time every minute, so one walked away from stops
 * costing a browser: an agent's after 5 minutes, saving what it holds of the sign-in first, as the
 * agent closing it would; a person's sign-in after half an hour, saving nothing, since they never
 * said they were done. Each api instance sweeps; two closing one browser at once is harmless, the
 * second finding it gone.
 */

const SWEEP_MS = 60_000;
const AGENT_IDLE_MS = 5 * 60_000;
const SIGN_IN_IDLE_MS = 30 * 60_000;
const BATCH = 20;

// An agent's browser closed as the agent would close it; one whose connection is gone, just closed.
function closeAgents(session: BrowserSessionRow): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const connection = $(await getConnectionWithCredentialById(session.connectionId));
		if (connection === null) {
			return $(await closeBrowserSession(session));
		}
		return $(await saveAndClose(session, connection));
	});
}

async function sweep(controller: BrowserSessionRow['controller'], idleMs: number, close: (session: BrowserSessionRow) => Promise<Result<void, ApiError>>, now: Date): Promise<void> {
	const idle = await listIdleBrowserSessions(controller, new Date(now.getTime() - idleMs), BATCH);
	if (idle.isErr()) {
		log.error('The browser sweeper could not list browsers', serializeError(idle.error));
		return;
	}
	for (const session of idle.value) {
		const closed = await close(session);
		if (closed.isErr()) {
			log.warn('A browser could not be closed', {sessionId: session.id, ...serializeError(closed.error)});
		}
	}
}

export async function sweepIdleBrowsers(now = new Date()): Promise<void> {
	await sweep('agent', AGENT_IDLE_MS, closeAgents, now);
	await sweep('person', SIGN_IN_IDLE_MS, closeBrowserSession, now);
}

/** Starts the sweeper, where the server has a browser backend. */
export async function startBrowserSweeper(): Promise<void> {
	if ((await browserBackend()) === null) {
		return;
	}
	setInterval(() => void sweepIdleBrowsers(), SWEEP_MS).unref();
}

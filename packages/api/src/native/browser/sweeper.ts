import {listIdleBrowserSessions} from '@proxy/db/browser-session';

import {browserBackend} from '../../backends/backends';
import {log, serializeError} from '../../observability/log';
import {closeBrowserSession} from './sessions';

/**
 * Closes the browsers a person opened to sign in and left for half an hour without saving, a few
 * at a time every minute, so a sign-in walked away from stops costing a browser; nothing is saved
 * from them. Each api instance sweeps; two closing one browser at once is harmless, the second
 * finding it gone.
 */

const SWEEP_MS = 60_000;
const SIGN_IN_IDLE_MS = 30 * 60_000;
const BATCH = 20;

export async function sweepIdleBrowsers(now = new Date()): Promise<void> {
	const idle = await listIdleBrowserSessions('person', new Date(now.getTime() - SIGN_IN_IDLE_MS), BATCH);
	if (idle.isErr()) {
		log.error('The browser sweeper could not list browsers', serializeError(idle.error));
		return;
	}
	for (const session of idle.value) {
		const closed = await closeBrowserSession(session);
		if (closed.isErr()) {
			log.warn('A browser could not be closed', {sessionId: session.id, ...serializeError(closed.error)});
		}
	}
}

/** Starts the sweeper, where the server has a browser backend. */
export async function startBrowserSweeper(): Promise<void> {
	if ((await browserBackend()) === null) {
		return;
	}
	setInterval(() => void sweepIdleBrowsers(), SWEEP_MS).unref();
}

import {listProfilesToSweep} from '@proxy/db/browser-session';

import {browserBackend} from '../../backends/backends';
import {log, serializeError} from '../../observability/log';
import {sweepProfile} from './sessions';

/**
 * Closes the tabs left unused, a few browsers at a time every minute, and the browsers left with
 * none, so one walked away from stops costing a browser: a task's tab after 5 minutes, or once its
 * task is finished, since a finished task's tabs are never taken up again; a member's own, or one
 * handed over, after half an hour without use, input in its live view counting. Each close saves
 * what the browser holds first, and the browser closes once it has no tabs left; one with no tabs
 * at all, as one whose first tab was never opened, is saved and closed after a minute. Each api
 * instance sweeps, the oldest browsers first, one at a time holding its lease (sessions.ts), a
 * sweep not started while the one before is still going.
 */

const SWEEP_MS = 60_000;
const AGENT_IDLE_MS = 5 * 60_000;
const PERSON_IDLE_MS = 30 * 60_000;
const EMPTY_MS = 60_000;
const BATCH = 20;

export async function sweepIdleBrowsers(now = new Date()): Promise<void> {
	const ago = (ms: number) => new Date(now.getTime() - ms);
	const since = {agentsTab: ago(AGENT_IDLE_MS), personsTab: ago(PERSON_IDLE_MS), emptyBrowser: ago(EMPTY_MS)};
	const profiles = await listProfilesToSweep(since, BATCH);
	if (profiles.isErr()) {
		log.error('The browser sweeper could not list browsers', serializeError(profiles.error));
		return;
	}
	for (const connectionId of profiles.value) {
		const swept = await sweepProfile(connectionId, since);
		if (swept.isErr()) {
			log.warn('A browser’s tabs could not be closed', {connectionId, ...serializeError(swept.error)});
		}
	}
}

/** Starts the sweeper, where the server has a browser backend. */
export async function startBrowserSweeper(): Promise<void> {
	if ((await browserBackend()) === null) {
		return;
	}
	let sweeping: Promise<void> | null = null;
	setInterval(() => {
		sweeping ??= sweepIdleBrowsers().finally(() => (sweeping = null));
	}, SWEEP_MS).unref();
}

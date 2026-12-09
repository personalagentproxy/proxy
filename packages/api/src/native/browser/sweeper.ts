import {listBrowsersToSweep} from '@proxy/db/browser-session';

import {browserBackend} from '../../backends/backends';
import {log, serializeError} from '../../observability/log';
import {sweepBrowser} from './sessions';

/**
 * Closes the browsers left unused, a few at a time every minute, so one walked away from stops
 * costing a browser: a task's after 5 minutes, or once its task is finished, since a finished
 * task's browser is never taken up again; the person's own, or one handed over, after half an hour
 * without use, input in its live view counting. Each close saves what the browser changed of the
 * sign-ins first, and leaves a browser used since it was listed. Each api instance sweeps, the
 * longest unused first, a sweep not started while the one before is still going.
 */

const SWEEP_MS = 60_000;
const AGENT_IDLE_MS = 5 * 60_000;
const PERSON_IDLE_MS = 30 * 60_000;
const BATCH = 20;

export async function sweepIdleBrowsers(now = new Date()): Promise<void> {
	const ago = (ms: number) => new Date(now.getTime() - ms);
	const since = {agents: ago(AGENT_IDLE_MS), persons: ago(PERSON_IDLE_MS)};
	const browsers = await listBrowsersToSweep(since, BATCH);
	if (browsers.isErr()) {
		log.error('The browser sweeper could not list browsers', serializeError(browsers.error));
		return;
	}
	for (const browser of browsers.value) {
		const swept = await sweepBrowser(browser, since);
		if (swept.isErr()) {
			log.warn('A browser could not be closed', {browserId: browser.id, ...serializeError(swept.error)});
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

import {deleteBrowsersAsleepSince, listBrowsersToSleep, touchBrowser} from '@proxy/db/browser-session';

import {browserBackend} from '../../backends/backends';
import {log, serializeError} from '../../observability/log';
import {sleepIdleTab} from './sessions';

/**
 * Puts the tabs left unused to sleep, a few at a time every minute, so one walked away from stops
 * costing a browser: any tab, an agent's or one the person drives, after 5 minutes without a step
 * or input in its live view. Each saves what its browser changed of the sign-ins first and keeps the
 * page it was at, where its next use opens it again; one used since it was listed is left, and one
 * that can't be put to sleep just now is tried again 5 minutes later, not before the others. A tab
 * asleep for a week is deleted. Each api instance sweeps, the longest unused first, a sweep not
 * started while the one before is still going.
 */

const SWEEP_MS = 60_000;
const IDLE_MS = 5 * 60_000;
const ASLEEP_KEPT_MS = 7 * 24 * 60 * 60_000;
const BATCH = 20;

export async function sweepIdleBrowsers(now = new Date()): Promise<void> {
	const since = new Date(now.getTime() - IDLE_MS);
	const browsers = await listBrowsersToSleep(since, BATCH);
	if (browsers.isErr()) {
		log.error('The browser sweeper could not list tabs', serializeError(browsers.error));
		return;
	}
	for (const browser of browsers.value) {
		const slept = await sleepIdleTab(browser, since);
		if (slept.isErr()) {
			log.warn('A tab could not be put to sleep', {browserId: browser.id, ...serializeError(slept.error)});
			await touchBrowser(browser.id);
		}
	}
	const deleted = await deleteBrowsersAsleepSince(new Date(now.getTime() - ASLEEP_KEPT_MS));
	if (deleted.isErr()) {
		log.error('The browser sweeper could not delete tabs long asleep', serializeError(deleted.error));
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

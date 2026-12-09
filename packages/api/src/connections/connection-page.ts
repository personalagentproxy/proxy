import {liveTabPagePath} from '@proxy/contracts/live-view';

import {env} from '../utils/env';

/**
 * A connection's page in the web app, which an agent hands the person where something there is
 * theirs to do, signing in again. None where the server has no address of its own.
 */
export function connectionPage(orgSlug: string, connectionId: string): string | null {
	return env.APP_URL ? `${env.APP_URL}/${orgSlug}/connections/${connectionId}` : null;
}

/**
 * A browser profile's page in the web app with one tab's live view open over it, which an agent
 * sends the person to watch the tab, or to take it over for a step only they can do. None where the
 * server has no address of its own.
 */
export function liveTabPage(orgSlug: string, connectionId: string, tabId: string): string | null {
	return env.APP_URL ? `${env.APP_URL}${liveTabPagePath(orgSlug, connectionId, tabId)}` : null;
}

import {env} from '../utils/env';

/**
 * A connection's page in the web app, which an agent hands the person where something there is
 * theirs to do: signing in again, or a step in a browser profile's browser handed to them. None where the
 * server has no address of its own.
 */
export function connectionPage(orgSlug: string, connectionId: string): string | null {
	return env.APP_URL ? `${env.APP_URL}/${orgSlug}/connections/${connectionId}` : null;
}

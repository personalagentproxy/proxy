import type {Experiment} from '@proxy/utils';
import {BROWSER_INTEGRATION_ID, isOffered, type Integration} from '@proxy/integrations';

import {browserBackend} from '../backends/backends';

/**
 * Which integrations are offered to the holder here: those of no experiment or of one the holder
 * has, and browser profiles only where the server has a browser backend. A connection made while
 * its integration was offered is kept once it no longer is, but left out of what the person and
 * agents are listed, and not found to an agent, until it is offered again.
 */
export async function offeredHere(holder: {experiments: Experiment[]}): Promise<(integration: Pick<Integration, 'id' | 'experiment'>) => boolean> {
	const browser = (await browserBackend()) !== null;
	return (integration) => isOffered(integration, holder) && (integration.id !== BROWSER_INTEGRATION_ID || browser);
}

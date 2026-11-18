import type {ApiIntegration} from '../../connections/integration';
import {handleCloseBrowserRoute, handleConnectWebsiteRoute, handleFinishSignInRoute, handleGetBrowserRoute, handleStartSignInRoute} from './routes';
import {closeBrowser} from './sessions';

/**
 * A website, connected by its address and signed in to in a browser on its page. Deleting it
 * closes its browser, where one is open, whoever drives it, saving nothing.
 */
export const WEBSITE_INTEGRATION: ApiIntegration = {
	id: 'website',
	connectors: {},
	connect: {
		kind: 'website',
		name: 'website',
		routes: () => ({
			handleConnect: handleConnectWebsiteRoute,
			handleStartSignIn: handleStartSignInRoute,
			handleGetBrowser: handleGetBrowserRoute,
			handleFinishSignIn: handleFinishSignInRoute,
			handleCloseBrowser: handleCloseBrowserRoute,
		}),
	},
	revoke: {per: 'connection', run: (connection) => closeBrowser(connection.id)},
};

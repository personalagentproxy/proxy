import type {ApiIntegration} from '../../connections/integration';
import {handleCloseBrowserRoute, handleConnectWebsiteRoute, handleFinishSignInRoute, handleGetBrowserRoute, handleStartSignInRoute} from './routes';
import {closeBeforeMove, closeBrowser} from './sessions';
import {runBrowserClose, runBrowserOpen, runBrowserRead} from './tools';

/**
 * A website, connected by its address and signed in to in a browser on its page, whose pages agents
 * read in a browser of their own. Deleting it closes its browser, where one is open, whoever drives
 * it, saving nothing; moving it to another organization closes it too, an agent's saving its
 * sign-in first.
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
	tools: {browser_open: runBrowserOpen, browser_read: runBrowserRead, browser_close: runBrowserClose},
	revoke: {per: 'connection', run: (connection) => closeBrowser(connection.id)},
	beforeMove: closeBeforeMove,
};

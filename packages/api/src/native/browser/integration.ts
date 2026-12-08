import type {ApiIntegration} from '../../connections/integration';
import {closeBeforeMove, closeBrowser} from './sessions';
import {runBrowserClick, runBrowserClose, runBrowserHandOver, runBrowserOpen, runBrowserRead, runBrowserScreenshot, runBrowserSelect, runBrowserType} from './tools';

/**
 * A browser profile, each member's own and more made beside it, as a vault is, never connected,
 * whose browser the person opens tabs of on its page to sign in to sites (routes.ts, mounted with
 * the vault's and the drive's), and in which agents read and act on any page, each task in a tab
 * of its own, which they hand to the person for a step of theirs. Deleting one closes its browser,
 * where one is open, every tab of it, saving nothing; moving one to another organization closes it
 * too, saving what it holds first, as every other close does.
 */
export const BROWSER_INTEGRATION: ApiIntegration = {
	id: 'browser',
	connectors: {},
	tools: {
		browser_open: runBrowserOpen,
		browser_read: runBrowserRead,
		browser_screenshot: runBrowserScreenshot,
		browser_close: runBrowserClose,
		browser_click: runBrowserClick,
		browser_type: runBrowserType,
		browser_select: runBrowserSelect,
		browser_hand_over: runBrowserHandOver,
	},
	revoke: {per: 'connection', run: (connection) => closeBrowser(connection.id)},
	beforeMove: closeBeforeMove,
};

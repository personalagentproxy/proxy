import type {ApiIntegration} from '../../connections/integration';
import {closeBeforeMove, closeBrowser} from './sessions';
import {runBrowserClick, runBrowserClose, runBrowserHandOver, runBrowserOpen, runBrowserRead, runBrowserScreenshot, runBrowserSelect, runBrowserType} from './tools';

/**
 * A browser profile (sessions.ts), each member's own and more made beside it, as a vault is, never
 * connected. Deleting one closes its browser, saving nothing; moving one to another organization
 * closes it too, saving what it holds first, as every other close does.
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

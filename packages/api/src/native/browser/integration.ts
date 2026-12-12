import type {ApiIntegration} from '../../connections/integration';
import {closeBrowsers} from './sessions';
import {
	runBrowserClick,
	runBrowserClose,
	runBrowserDevtools,
	runBrowserDownload,
	runBrowserEvaluate,
	runBrowserHandOver,
	runBrowserOpen,
	runBrowserRead,
	runBrowserScreenshot,
	runBrowserSelect,
	runBrowserType,
} from './tools';

/**
 * A browser profile (sessions.ts), each member's own, never connected, shared nor moved. Deleting
 * one, as its member leaves, closes its browsers, saving nothing.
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
		browser_devtools: runBrowserDevtools,
		browser_evaluate: runBrowserEvaluate,
		browser_download: runBrowserDownload,
	},
	revoke: {per: 'connection', run: (connection) => closeBrowsers(connection.id)},
};

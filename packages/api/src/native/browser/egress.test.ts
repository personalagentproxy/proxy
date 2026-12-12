import {beforeEach, describe, expect, mock, test} from 'bun:test';

import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';
import type {BrowserBackend} from '@proxy/backends/browser/backend';

/**
 * The desktop app's token for browsing from its computer, on the fake browser backend; the
 * profile's setting and its browsers going out through the computer are tested with the
 * profile's other routes (routes.test.ts).
 */

let backend: BrowserBackend | null = null;
mock.module('../../backends/backends', () => ({browserBackend: async () => backend}));
mock.module('@proxy/db/browser-session', () => ({getBrowseFromComputer: async () => undefined, setBrowseFromComputer: async () => undefined}));

const {handleDesktopEgressLinkRoute} = await import('./egress');

const DEVICE = '0b6b3a52-3d0e-4f1c-9a43-6f1b2c3d4e5f';

function request(body: unknown) {
	return {user: {sessionId: 'session-1', userId: 'user-1', email: 'alex@example.com'}, params: {}, body} as never;
}

beforeEach(() => {
	backend = fakeBrowserBackend();
});

describe('the desktop app’s link token', () => {
	test('is the backend’s, for the person signed in and the computer the app says it is', async () => {
		expect((await handleDesktopEgressLinkRoute(request({deviceId: DEVICE}))).unwrap()).toEqual({offered: true, url: 'wss://relay.test/link', token: `token-user-1-${DEVICE}`});
	});

	test('is not offered where the backend can’t, or there is none', async () => {
		const {egress: _egress, ...without}: FakeBrowserBackend = fakeBrowserBackend();
		backend = without;
		expect((await handleDesktopEgressLinkRoute(request({deviceId: DEVICE}))).unwrap()).toEqual({offered: false});
		backend = null;
		expect((await handleDesktopEgressLinkRoute(request({deviceId: DEVICE}))).unwrap()).toEqual({offered: false});
	});

	test('refuses a computer that names itself other than by its id', async () => {
		expect((await handleDesktopEgressLinkRoute(request({deviceId: 'my laptop'}))).unwrapErr()).toMatchObject({kind: 'parse_error'});
	});
});

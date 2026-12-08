import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok} from 'ts-results-es';

import type {Experiment} from '@proxy/utils';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

/**
 * Each member's own browser profile, made the first time it could be used, where profiles are
 * offered: the organization with the experiment, and the server with a browser backend.
 */

const createMissingOwnConnection = mock(async () => Ok(undefined));
mock.module('@proxy/db/own-connection', () => ({createMissingOwnConnection}));

let backend: FakeBrowserBackend | null = fakeBrowserBackend();
mock.module('../../backends/backends', () => ({browserBackend: async () => backend}));

const {browserOffered, ensureBrowserProfile, profileTitle} = await import('./profiles');

const experiments: Experiment[] = ['browser'];

beforeEach(() => {
	createMissingOwnConnection.mockClear();
	backend = fakeBrowserBackend();
});

describe('browser profiles', () => {
	test('are offered with the experiment and a browser backend, and not without either', async () => {
		expect(await browserOffered({experiments})).toBe(true);
		expect(await browserOffered({experiments: []})).toBe(false);

		backend = null;
		expect(await browserOffered({experiments})).toBe(false);
	});

	test('make the member’s own where it could be used, reading and acting by default', async () => {
		(await ensureBrowserProfile({orgId: 'org-1', userId: 'user-1', experiments})).unwrap();
		expect(createMissingOwnConnection).toHaveBeenCalledWith({orgId: 'org-1', userId: 'user-1', integrationId: 'browser', defaults: ['read', 'act']});
	});

	test('make none for a shared agent, which is no member’s, nor where profiles aren’t offered', async () => {
		(await ensureBrowserProfile({orgId: 'org-1', userId: null, experiments})).unwrap();
		(await ensureBrowserProfile({orgId: 'org-1', userId: 'user-1', experiments: []})).unwrap();
		backend = null;
		(await ensureBrowserProfile({orgId: 'org-1', userId: 'user-1', experiments})).unwrap();

		expect(createMissingOwnConnection).not.toHaveBeenCalled();
	});

	test('are called by the name given, the member’s own “My browser”', () => {
		expect(profileTitle({name: 'Shopping'})).toBe('Shopping');
		expect(profileTitle({name: null})).toBe('My browser');
	});
});

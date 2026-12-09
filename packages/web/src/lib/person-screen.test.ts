/// <reference types="bun" />

import {describe, expect, mock, test} from 'bun:test';
import {Err, Ok} from 'ts-results-es';
import type {setScreen} from '@/client/me-client';
import {rememberBrowserScreen} from '@/lib/person-screen';

describe('rememberBrowserScreen', () => {
	test('sets a desktop’s for a person without one, once, and again only after it failed', async () => {
		const save = mock<typeof setScreen>(async () => Ok(undefined));
		const laptop = {width: 1512, height: 982};
		rememberBrowserScreen({width: 1920, height: 1080}, laptop, save);
		rememberBrowserScreen(null, {width: 390, height: 844}, save);
		expect(save).not.toHaveBeenCalled();

		save.mockImplementationOnce(async () =>
			Err({kind: 'timeout', url: '/api/me/screen', timeoutMs: 1}),
		);
		rememberBrowserScreen(null, laptop, save);
		rememberBrowserScreen(null, laptop, save);
		expect(save).toHaveBeenCalledTimes(1);
		expect(save).toHaveBeenCalledWith(laptop);
		await Promise.resolve();
		await Promise.resolve();

		rememberBrowserScreen(null, laptop, save);
		expect(save).toHaveBeenCalledTimes(2);
		await Promise.resolve();
		rememberBrowserScreen(null, laptop, save);
		expect(save).toHaveBeenCalledTimes(2);
	});
});

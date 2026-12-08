import {describe, expect, test} from 'bun:test';
import type {BrowserContext, PageScreenshotOptions} from 'playwright-core';

import {screenshotPage} from './screenshot';

/**
 * Picturing the browser's page, on a stand-in for Playwright's page: where it is before and after
 * the picture, and what it was asked to picture it with.
 */

type FakePage = {asked: PageScreenshotOptions[]; context: BrowserContext};

// A browser whose one page is at `urls[0]`, then at `urls[1]` once pictured; `fails` makes picturing it throw.
function fakeBrowser(urls: [string, string?], fails = false): FakePage {
	const asked: PageScreenshotOptions[] = [];
	let at = urls[0];
	const page = {
		url: () => at,
		title: async () => 'Your orders',
		waitForLoadState: async () => undefined,
		locator: (selector: string) => ({selector}),
		screenshot: async (options: PageScreenshotOptions) => {
			asked.push(options);
			if (fails) {
				throw new Error('Timeout 20000ms exceeded');
			}
			at = urls[1] ?? urls[0];
			return Buffer.from([137, 80, 78, 71]);
		},
	};
	// Only what screenshotPage uses of a context and a page is here.
	const context: BrowserContext = {pages: () => [page]} as never;
	return {asked, context};
}

describe('picturing the page', () => {
	test('takes a PNG of the window, or of the whole page, with every frame blacked out', async () => {
		const browser = fakeBrowser(['https://shop.example.com/orders']);
		expect((await screenshotPage(browser.context, 'shop.example.com', false)).unwrap()).toEqual({
			kind: 'taken',
			png: new Uint8Array([137, 80, 78, 71]),
			title: 'Your orders',
			url: 'https://shop.example.com/orders',
		});
		await screenshotPage(browser.context, 'shop.example.com', true);

		expect(browser.asked.map((options) => options.fullPage)).toEqual([false, true]);
		expect(browser.asked[0]).toMatchObject({type: 'png', mask: [{selector: 'iframe'}], maskColor: '#000000'});
	});

	test('takes nothing of a page off the site, saying only where it is', async () => {
		const browser = fakeBrowser(['https://pay.example.net/checkout']);
		expect((await screenshotPage(browser.context, 'shop.example.com', false)).unwrap()).toEqual({kind: 'off_site', url: 'https://pay.example.net/checkout'});
		expect(browser.asked).toEqual([]);
	});

	test('keeps nothing of a page that went off the site while it was pictured', async () => {
		const browser = fakeBrowser(['https://shop.example.com/pay', 'https://pay.example.net/checkout']);
		expect((await screenshotPage(browser.context, 'shop.example.com', false)).unwrap()).toEqual({kind: 'off_site', url: 'https://pay.example.net/checkout'});
	});

	test('says a picture that took too long was given up', async () => {
		const browser = fakeBrowser(['https://shop.example.com/orders'], true);
		expect((await screenshotPage(browser.context, 'shop.example.com', true)).unwrapErr()).toMatchObject({
			kind: 'provider_unreachable',
			message: expect.stringContaining('could not be pictured'),
		});
	});
});

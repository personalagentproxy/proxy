import {describe, expect, test} from 'bun:test';
import type {BrowserContext} from 'playwright-core';

import {addressOnSite, isSitePage, readPage} from './page';
import type {AxNode} from './outline';

/**
 * The guard that keeps an agent on the site, and what it is shown of a page: in a stand-in
 * browser, whose page is wherever a test puts it and whose tree is one heading.
 */

const SITE = 'shop.example.com';

describe('the pages of the site', () => {
	test('are its host’s and its subdomains’, over https', () => {
		expect(isSitePage(SITE, 'https://shop.example.com/orders')).toBe(true);
		expect(isSitePage(SITE, 'https://www.shop.example.com/')).toBe(true);
		expect(isSitePage(SITE, 'https://help.shop.example.com/contact')).toBe(true);
		expect(isSitePage(SITE, 'http://shop.example.com/')).toBe(false);
		expect(isSitePage(SITE, 'https://shop.example.com.evil.test/')).toBe(false);
		expect(isSitePage(SITE, 'https://evilshop.example.com/')).toBe(false);
		expect(isSitePage(SITE, 'about:blank')).toBe(false);
		expect(isSitePage(SITE, 'not an address')).toBe(false);
	});
});

describe('the address an agent asks for', () => {
	test('none is the site’s start page', () => {
		expect(addressOnSite(SITE, undefined, null).unwrap()).toBe('https://shop.example.com/');
		expect(addressOnSite(SITE, '  ', 'https://shop.example.com/orders').unwrap()).toBe('https://shop.example.com/');
	});

	test('a whole address of the site is taken as it is, with or without its scheme', () => {
		expect(addressOnSite(SITE, 'https://www.shop.example.com/orders?page=2', null).unwrap()).toBe('https://www.shop.example.com/orders?page=2');
		expect(addressOnSite(SITE, 'help.shop.example.com/contact', null).unwrap()).toBe('https://help.shop.example.com/contact');
	});

	test('a path goes on from the page the browser is at, where that is the site’s, else from the start page', () => {
		expect(addressOnSite(SITE, '/account', 'https://www.shop.example.com/orders').unwrap()).toBe('https://www.shop.example.com/account');
		expect(addressOnSite(SITE, 'details?id=3', 'https://shop.example.com/orders/123').unwrap()).toBe('https://shop.example.com/orders/details?id=3');
		expect(addressOnSite(SITE, '/account', 'https://login.other.test/sso').unwrap()).toBe('https://shop.example.com/account');
		expect(addressOnSite(SITE, '/account', null).unwrap()).toBe('https://shop.example.com/account');
		// Another site's host, without a scheme, is a path of this one.
		expect(addressOnSite(SITE, 'shop.example.com.evil.test/x', null).unwrap()).toBe('https://shop.example.com/shop.example.com.evil.test/x');
	});

	test('anything else is refused, saying the site’s pages are what opens', () => {
		for (const asked of ['https://evil.test/', 'http://shop.example.com/', '//evil.test/x', '\\\\evil.test', 'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@shop.example.com/']) {
			const refused = addressOnSite(SITE, asked, 'https://shop.example.com/orders');
			expect(refused.isErr(), asked).toBe(true);
			expect(refused.unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('only the site’s own pages open here')});
		}
	});
});

// A browser whose last page is at `url`, its tree a heading, moving to `after` once its tree is read.
function browserAt(url: string, after = url): BrowserContext {
	let at = url;
	const nodes: AxNode[] = [
		{nodeId: '1', ignored: false, role: {type: 'internalRole', value: 'RootWebArea'}, childIds: ['2']},
		{
			nodeId: '2',
			ignored: false,
			role: {type: 'role', value: 'heading'},
			name: {type: 'computedString', value: 'Your account'},
			parentId: '1',
			properties: [{name: 'level', value: {type: 'integer', value: 1}}],
		},
	];
	const page = {url: () => at, title: async () => 'Account', waitForLoadState: async () => undefined};
	const cdp = {
		send: async () => {
			at = after;
			return {nodes};
		},
		detach: async () => undefined,
	};
	return {pages: () => [{url: () => 'https://shop.example.com/first'}, page], newCDPSession: async () => cdp} as never;
}

describe('reading the page', () => {
	test('reads the browser’s last page, as its title, address and outline', async () => {
		expect((await readPage(browserAt('https://shop.example.com/account'), SITE, 1)).unwrap()).toBe('Page: Account\nAddress: https://shop.example.com/account\n\n- heading "Your account" [level=1]');
	});

	test('of a page off the site, says only where it is', async () => {
		const offSite = (await readPage(browserAt('https://login.other.test/sso?next=/account'), SITE, 1)).unwrap();
		expect(offSite).toBe(
			'The browser is at https://login.other.test/sso?next=/account, which is not a page of shop.example.com, so nothing of it is shown. Open a page of shop.example.com with browser_open to go on.',
		);
	});

	test('of a page that went off the site while it was read, shows nothing of it', async () => {
		const moved = (await readPage(browserAt('https://shop.example.com/account', 'https://evil.test/'), SITE, 1)).unwrap();
		expect(moved).not.toContain('Your account');
		expect(moved).toContain('The browser is at https://evil.test/');
	});

	test('a part past the last is refused, saying how many there are', async () => {
		expect((await readPage(browserAt('https://shop.example.com/account'), SITE, 2)).unwrapErr()).toMatchObject({kind: 'validation_error', message: 'The page has one part: give a part from 1 to 1.'});
	});
});

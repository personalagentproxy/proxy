import {describe, expect, test} from 'bun:test';
import type {BrowserContext} from 'playwright-core';

import {addressOf, readPage} from './page';
import type {AxNode} from './outline';

/**
 * The address an agent asks for, and what it is shown of a page: in a stand-in browser, whose
 * page is wherever a test puts it and whose tree is one heading.
 */

const SITE = 'shop.example.com';

describe('the address an agent asks for', () => {
	test('none is the site’s start page', () => {
		expect(addressOf(SITE, undefined, null).unwrap()).toBe('https://shop.example.com/');
		expect(addressOf(SITE, '  ', 'https://shop.example.com/orders').unwrap()).toBe('https://shop.example.com/');
	});

	test('a whole address is taken as it is, the site’s or any other’s, over https or http', () => {
		expect(addressOf(SITE, 'https://www.shop.example.com/orders?page=2', null).unwrap()).toBe('https://www.shop.example.com/orders?page=2');
		expect(addressOf(SITE, 'https://other.example.org/a', 'https://shop.example.com/orders').unwrap()).toBe('https://other.example.org/a');
		expect(addressOf(SITE, 'http://old.example.org/', null).unwrap()).toBe('http://old.example.org/');
		expect(addressOf(SITE, '//other.example.org/x', 'https://shop.example.com/orders').unwrap()).toBe('https://other.example.org/x');
	});

	test('the site’s host, or a subdomain’s, without a scheme is that page over https', () => {
		expect(addressOf(SITE, 'help.shop.example.com/contact', null).unwrap()).toBe('https://help.shop.example.com/contact');
	});

	test('a path goes on from the page the browser is at, where that is a web page, else from the start page', () => {
		expect(addressOf(SITE, '/account', 'https://www.shop.example.com/orders').unwrap()).toBe('https://www.shop.example.com/account');
		expect(addressOf(SITE, 'details?id=3', 'https://shop.example.com/orders/123').unwrap()).toBe('https://shop.example.com/orders/details?id=3');
		expect(addressOf(SITE, '/account', 'https://login.other.example.org/sso').unwrap()).toBe('https://login.other.example.org/account');
		expect(addressOf(SITE, '/account', 'about:blank').unwrap()).toBe('https://shop.example.com/account');
		expect(addressOf(SITE, '/account', null).unwrap()).toBe('https://shop.example.com/account');
		// Another site's host, without a scheme, is a path.
		expect(addressOf(SITE, 'other.example.org/x', null).unwrap()).toBe('https://shop.example.com/other.example.org/x');
	});

	test('what is no web page’s address is refused', () => {
		for (const asked of ['javascript:alert(1)', 'file:///etc/passwd', 'mailto:dana@example.com', 'chrome://settings']) {
			const refused = addressOf(SITE, asked, 'https://shop.example.com/orders');
			expect(refused.isErr(), asked).toBe(true);
			expect(refused.unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('is not the address of a web page')});
		}
	});
});

// A browser whose last page is at `url`, its tree a heading.
function browserAt(url: string): BrowserContext {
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
	const page = {url: () => url, title: async () => 'Account', waitForLoadState: async () => undefined};
	const cdp = {
		send: async () => ({nodes}),
		detach: async () => undefined,
	};
	return {pages: () => [{url: () => 'https://shop.example.com/first'}, page], newCDPSession: async () => cdp} as never;
}

describe('reading the page', () => {
	test('reads the browser’s last page, as its title, address and outline, wherever it is', async () => {
		expect((await readPage(browserAt('https://shop.example.com/account'), 1)).unwrap()).toBe('Page: Account\nAddress: https://shop.example.com/account\n\n- heading "Your account" [level=1]');
		expect((await readPage(browserAt('https://login.other.example.org/sso'), 1)).unwrap()).toContain('Address: https://login.other.example.org/sso');
	});

	test('a part past the last is refused, saying how many there are', async () => {
		expect((await readPage(browserAt('https://shop.example.com/account'), 2)).unwrapErr()).toMatchObject({kind: 'validation_error', message: 'The page has one part: give a part from 1 to 1.'});
	});
});

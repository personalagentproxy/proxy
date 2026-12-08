import {describe, expect, test} from 'bun:test';
import type {BrowserContext} from 'playwright-core';

import {addressOf, readPage, wholeAddress} from './page';
import type {AxNode} from './outline';

/**
 * The address an agent asks for, and what it is shown of a page: in a stand-in browser, whose
 * page is wherever a test puts it and whose tree is one heading.
 */

describe('the address an agent asks for', () => {
	test('a whole address is taken as it is, of any site, over https or http', () => {
		expect(addressOf('https://www.shop.example.com/orders?page=2', null).unwrap()).toBe('https://www.shop.example.com/orders?page=2');
		expect(addressOf('https://other.example.org/a', 'https://shop.example.com/orders').unwrap()).toBe('https://other.example.org/a');
		expect(addressOf('http://old.example.org/', 'about:blank').unwrap()).toBe('http://old.example.org/');
		expect(addressOf('  HTTPS://Shop.Example.com  ', null).unwrap()).toBe('https://shop.example.com/');
	});

	test('a host without a scheme is that page over https, wherever the browser is', () => {
		expect(addressOf('amazon.com/orders', null).unwrap()).toBe('https://amazon.com/orders');
		expect(addressOf('help.shop.example.com/contact', 'https://other.example.org/a').unwrap()).toBe('https://help.shop.example.com/contact');
		expect(addressOf('example.org', 'about:blank').unwrap()).toBe('https://example.org/');
		expect(addressOf('shop.example.com:8443/cart', null).unwrap()).toBe('https://shop.example.com:8443/cart');
		expect(addressOf('bücher.de', null).unwrap()).toBe('https://xn--bcher-kva.de/');
	});

	test('a path goes on from the page the browser is at', () => {
		expect(addressOf('/account', 'https://www.shop.example.com/orders').unwrap()).toBe('https://www.shop.example.com/account');
		expect(addressOf('details?id=3', 'https://shop.example.com/orders/123').unwrap()).toBe('https://shop.example.com/orders/details?id=3');
		expect(addressOf('./next', 'https://shop.example.com/orders/123').unwrap()).toBe('https://shop.example.com/orders/next');
		expect(addressOf('?page=2', 'https://shop.example.com/orders').unwrap()).toBe('https://shop.example.com/orders?page=2');
		expect(addressOf('//other.example.org/x', 'https://shop.example.com/orders').unwrap()).toBe('https://other.example.org/x');
	});

	test('a file’s name alone goes on from a web page, though it could be a host, and is that host from no page', () => {
		expect(addressOf('index.html', 'https://shop.example.com/help/start').unwrap()).toBe('https://shop.example.com/help/index.html');
		expect(addressOf('README.md', 'https://code.example.org/acme/tools/').unwrap()).toBe('https://code.example.org/acme/tools/README.md');
		expect(addressOf('report.pdf?v=2', 'https://shop.example.com/files/').unwrap()).toBe('https://shop.example.com/files/report.pdf?v=2');
		expect(addressOf('example.org', 'https://shop.example.com/a').unwrap()).toBe('https://example.org/');
		expect(addressOf('README.md', 'about:blank').unwrap()).toBe('https://readme.md/');
		expect(addressOf('index.html', null).unwrap()).toBe('https://index.html/');
	});

	test('a path is refused where the browser is at no web page, as a new one is', () => {
		for (const current of [null, 'about:blank']) {
			expect(addressOf('/account', current).unwrapErr()).toMatchObject({
				kind: 'validation_error',
				message: expect.stringContaining('/account is a path, but the browser is at no web page to go on from'),
			});
		}
	});

	test('nothing at all is refused, asking for an address', () => {
		expect(addressOf('  ', 'https://shop.example.com/orders').unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('Give the address of the page to open')});
	});

	test('what is no web page’s address is refused, wherever the browser is', () => {
		for (const asked of ['javascript:alert(1)', 'file:///etc/passwd', 'mailto:dana@example.com', 'chrome://settings', 'localhost:3000']) {
			for (const current of ['https://shop.example.com/orders', null]) {
				const refused = addressOf(asked, current);
				expect(refused.isErr(), `${asked} from ${current}`).toBe(true);
				expect(refused.unwrapErr()).toMatchObject({kind: 'validation_error', message: expect.stringContaining('is not the address of a web page')});
			}
		}
	});

	test('tells a whole address from a path before any browser is open', () => {
		expect(wholeAddress('example.org/a').unwrap()).toBe('https://example.org/a');
		expect(wholeAddress('/a').unwrap()).toBeNull();
		expect(wholeAddress('orders/2').unwrap()).toBeNull();
		expect(wholeAddress('mailto:dana@example.com').isErr()).toBe(true);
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

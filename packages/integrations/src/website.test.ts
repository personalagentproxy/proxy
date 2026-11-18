import {describe, expect, test} from 'bun:test';

import {readSiteAddress} from './website';

describe('readSiteAddress', () => {
	test('is the host, lowercased, without www., however the address is typed', () => {
		for (const address of [
			'amazon.com',
			'Amazon.com',
			' www.amazon.com ',
			'https://www.amazon.com/gp/your-account/order-history?ref=nav',
			'amazon.com.',
			'https://amazon.com:443/',
		]) {
			expect(readSiteAddress(address), address).toEqual({kind: 'site', host: 'amazon.com'});
		}
	});

	test('keeps a subdomain other than www, and only the first www.', () => {
		expect(readSiteAddress('smile.amazon.co.uk')).toEqual({
			kind: 'site',
			host: 'smile.amazon.co.uk',
		});
		expect(readSiteAddress('www.www.example.org')).toEqual({kind: 'site', host: 'www.example.org'});
	});

	test('spells an internationalized name as the URL does', () => {
		expect(readSiteAddress('bücher.de')).toEqual({kind: 'site', host: 'xn--bcher-kva.de'});
	});

	test('refuses the sites that move money, and their subdomains, naming the host', () => {
		expect(readSiteAddress('venmo.com')).toEqual({kind: 'refused', host: 'venmo.com'});
		expect(readSiteAddress('https://www.paypal.com/myaccount')).toEqual({
			kind: 'refused',
			host: 'paypal.com',
		});
		expect(readSiteAddress('secure.chase.com')).toEqual({
			kind: 'refused',
			host: 'secure.chase.com',
		});
		expect(readSiteAddress('cash.app')).toEqual({kind: 'refused', host: 'cash.app'});
	});

	test('takes a site whose name only ends as a refused one’s does', () => {
		expect(readSiteAddress('notpaypal.com')).toEqual({kind: 'site', host: 'notpaypal.com'});
		expect(readSiteAddress('paypal.com.example.net')).toEqual({
			kind: 'site',
			host: 'paypal.com.example.net',
		});
	});

	test('refuses anything but https', () => {
		expect(readSiteAddress('http://amazon.com')).toEqual({kind: 'invalid'});
		expect(readSiteAddress('ftp://amazon.com')).toEqual({kind: 'invalid'});
		expect(readSiteAddress('javascript:alert(1)')).toEqual({kind: 'invalid'});
	});

	test('refuses a port or a sign-in in the address', () => {
		expect(readSiteAddress('amazon.com:8443')).toEqual({kind: 'invalid'});
		expect(readSiteAddress('https://someone:secret@amazon.com')).toEqual({kind: 'invalid'});
	});

	test('refuses what is no public hostname: a machine’s own name, an IP address, one label', () => {
		for (const address of [
			'localhost',
			'localhost:3000',
			'printer.local',
			'db.internal',
			'127.0.0.1',
			'10.0.0.8',
			'https://[::1]/',
			'intranet',
			'www',
			'www.com',
			'',
			'   ',
			'not a site',
			'under_score.com',
			'-dash.com',
		]) {
			expect(readSiteAddress(address), address).toEqual({kind: 'invalid'});
		}
	});
});

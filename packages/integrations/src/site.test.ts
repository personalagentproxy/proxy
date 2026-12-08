import {describe, expect, test} from 'bun:test';

import {isOnSite} from './site';

describe('isOnSite', () => {
	test('is the site’s own host, or any of its subdomains', () => {
		expect(isOnSite('amazon.com', 'amazon.com')).toBe(true);
		expect(isOnSite('amazon.com', 'www.amazon.com')).toBe(true);
		expect(isOnSite('amazon.com', 'smile.eu.amazon.com')).toBe(true);
	});

	test('is not another site whose name merely ends the same, nor the site’s parent', () => {
		expect(isOnSite('amazon.com', 'notamazon.com')).toBe(false);
		expect(isOnSite('amazon.com', 'amazon.com.example.org')).toBe(false);
		expect(isOnSite('smile.amazon.com', 'amazon.com')).toBe(false);
	});
});

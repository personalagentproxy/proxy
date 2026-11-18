import {describe, expect, mock, test} from 'bun:test';
import {randomBytes} from 'node:crypto';

// A key of the size ENCRYPTION_KEY has, so the snapshot is encrypted as it is on a server.
mock.module('../../utils/env', () => ({env: {ENCRYPTION_KEY: randomBytes(32).toString('base64')}}));

const {decryptSnapshot, encryptSnapshot} = await import('./snapshot');
const {encryptSecret} = await import('../../utils/secret-crypto');

const snapshot = {
	cookies: [
		{name: 'session-id', value: '123-4567', domain: '.shop.example.com', path: '/', expires: 1_800_000_000, httpOnly: true, secure: true, sameSite: 'Lax' as const},
		{name: 'pref', value: 'en ✓', domain: 'shop.example.com', path: '/account', expires: -1, httpOnly: false, secure: true, sameSite: 'None' as const, partitionKey: 'https://shop.example.com'},
	],
	origins: [
		{origin: 'https://shop.example.com', localStorage: [{name: 'device', value: '{"id":"d-1"}'}]},
		{origin: 'https://help.shop.example.com', localStorage: []},
	],
};

describe('a snapshot as a credential', () => {
	test('comes back as it was saved, a partitioned cookie’s partition included, and is not stored in the clear', () => {
		const credential = encryptSnapshot(snapshot).unwrap();

		expect(credential).not.toContain('123-4567');
		expect(decryptSnapshot(credential).unwrap()).toEqual(snapshot);
	});

	test('a credential that is no snapshot, or was tampered with, is an error', () => {
		expect(decryptSnapshot(encryptSecret(JSON.stringify({cookies: 'none'})).unwrap()).isErr()).toBe(true);
		const credential = encryptSnapshot(snapshot).unwrap();
		expect(decryptSnapshot(`${credential.slice(0, -4)}AAAA`).isErr()).toBe(true);
	});
});

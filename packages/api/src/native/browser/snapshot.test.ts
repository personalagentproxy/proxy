import {describe, expect, mock, test} from 'bun:test';
import {randomBytes} from 'node:crypto';

// A key of the size ENCRYPTION_KEY has, so the snapshot is encrypted as it is on a server.
mock.module('../../utils/env', () => ({env: {ENCRYPTION_KEY: randomBytes(32).toString('base64')}}));

const {decryptSnapshot, encryptSnapshot, mergeSignIns, rebase} = await import('./snapshot');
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

describe('merging what a browser changed into the profile’s sign-ins', () => {
	const cookie = (name: string, value: string, more: object = {}) => ({
		name,
		value,
		domain: '.shop.example.com',
		path: '/',
		expires: -1,
		httpOnly: true,
		secure: true,
		sameSite: 'Lax' as const,
		...more,
	});
	const items = (origin: string, entries: Record<string, string>) => ({origin, localStorage: Object.entries(entries).map(([name, value]) => ({name, value}))});
	const AT = 1_800_000_000_000;

	test('puts in what the browser added or changed, takes out what it removed, and leaves the rest as stored', () => {
		const base = {cookies: [cookie('a', '1'), cookie('b', '1'), cookie('c', '1')], origins: []};
		const stored = {cookies: [cookie('a', '1'), cookie('b', '2'), cookie('c', '2'), cookie('d', '1')], origins: []};
		const now = {cookies: [cookie('a', '2'), cookie('b', '1'), cookie('e', '1')], origins: []};

		// a changed here, b and c changed elsewhere (c removed here), d added elsewhere, e added here.
		expect(mergeSignIns(stored, base, now, AT).cookies).toEqual([cookie('a', '2'), cookie('b', '2'), cookie('d', '1'), cookie('e', '1')]);
	});

	test('tells cookies of one name apart by domain, path and partition', () => {
		const partitioned = cookie('a', '2', {partitionKey: 'https://other.example.net'});
		const now = {cookies: [cookie('a', '1'), cookie('a', '1', {path: '/account'}), partitioned], origins: []};
		expect(mergeSignIns({cookies: [cookie('a', '1')], origins: []}, {cookies: [cookie('a', '1')], origins: []}, now, AT).cookies).toEqual(now.cookies);
	});

	test('drops cookies expired, wherever they came from', () => {
		const stale = cookie('old', '1', {expires: AT / 1000 - 1});
		const fresh = cookie('new', '1', {expires: AT / 1000 + 60});
		expect(mergeSignIns({cookies: [stale], origins: []}, {cookies: [], origins: []}, {cookies: [fresh], origins: []}, AT).cookies).toEqual([fresh]);
	});

	test('merges localStorage item by item on the origins the browser read, and leaves the others as stored', () => {
		const stored = {cookies: [], origins: [items('https://shop.example.com', {cart: '2', theme: 'dark'}), items('https://bank.example.org', {device: 'd-1'})]};
		const base = {cookies: [], origins: [items('https://shop.example.com', {cart: '1', seen: '1'})]};
		const now = {cookies: [], origins: [items('https://shop.example.com', {cart: '1', lang: 'en'}), items('https://help.example.com', {})]};

		expect(mergeSignIns(stored, base, now, AT).origins).toEqual([items('https://shop.example.com', {cart: '2', theme: 'dark', lang: 'en'}), items('https://bank.example.org', {device: 'd-1'})]);
	});

	test('what a browser and the profile agree on after a save is all it holds, and what it knew of origins it didn’t read', () => {
		const base = {cookies: [cookie('a', '1')], origins: [items('https://shop.example.com', {cart: '1'}), items('https://bank.example.org', {device: 'd-1'})]};
		const now = {cookies: [cookie('b', '1')], origins: [items('https://shop.example.com', {})]};
		expect(rebase(base, now)).toEqual({cookies: [cookie('b', '1')], origins: [items('https://shop.example.com', {}), items('https://bank.example.org', {device: 'd-1'})]});
	});
});

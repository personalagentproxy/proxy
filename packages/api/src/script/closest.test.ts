import {describe, expect, test} from 'bun:test';

import {closest} from './closest';

const IDS = ['cmx4k2p9q0001ab01xyzw7rt3', 'cmx4k2p9q0002ab01lmno5uv8', 'cmy7d8s1f0003cd02pqrs9gh4'];

describe('closest', () => {
	test('an id with one character mistyped, left out or added finds the one meant', () => {
		expect(closest('cmx4k2p9q0001ab01xyzw7rt4', IDS)).toEqual(['cmx4k2p9q0001ab01xyzw7rt3']);
		expect(closest('cmx4k2p9q0001ab01xyzw7r3', IDS)).toEqual(['cmx4k2p9q0001ab01xyzw7rt3']);
		expect(closest('cmx4k2p9q0001ab01xyzw7rtt3', IDS)).toEqual(['cmx4k2p9q0001ab01xyzw7rt3']);
	});

	test('every one as close as the closest is named', () => {
		expect(closest('mail-3', ['mail-1', 'mail-2', 'calendar-1'])).toEqual(['mail-1', 'mail-2']);
	});

	test('none where the id is among them, is like none of them, or there are none', () => {
		expect(closest('cmx4k2p9q0001ab01xyzw7rt3', IDS)).toEqual([]);
		expect(closest('google', IDS)).toEqual([]);
		expect(closest('cmx4k2p9q0001ab01xyzw7rt4', [])).toEqual([]);
	});
});

import {describe, expect, test} from 'bun:test';

import {keyOf, mousePath, nearby} from './human';

const WINDOW = {width: 1280, height: 720};

describe('the mouse’s path', () => {
	test('ends where it goes, in whole pixels, in steps that are more the farther it goes', () => {
		const short = mousePath({x: 100, y: 100}, {x: 140, y: 110}, WINDOW);
		const long = mousePath({x: 100, y: 100}, {x: 900, y: 600}, WINDOW);

		expect(short.at(-1)).toEqual({x: 140, y: 110});
		expect(long.at(-1)).toEqual({x: 900, y: 600});
		expect(long.length).toBeGreaterThan(short.length);
		expect(long.length).toBeLessThanOrEqual(30);
		expect([...short, ...long].every(({x, y}) => Number.isInteger(x) && Number.isInteger(y))).toBe(true);
	});

	test('bows off the straight line, and slows towards its end', () => {
		const path = mousePath({x: 100, y: 400}, {x: 900, y: 400}, WINDOW);
		expect(path.some(({y}) => y !== 400)).toBe(true);
		const gaps = path.slice(1).map((point, index) => Math.abs(point.x - (path[index]?.x ?? 0)));
		expect(gaps.at(-1)).toBeLessThan(Math.max(...gaps));
	});

	test('stays in the window, as does where it is taken to have come from', () => {
		for (let run = 0; run < 50; run++) {
			const from = nearby({x: 2, y: 3}, WINDOW);
			const path = mousePath(from, {x: 2, y: 3}, WINDOW);
			expect([from, ...path].every(({x, y}) => x >= 0 && y >= 0 && x < WINDOW.width && y < WINDOW.height)).toBe(true);
		}
	});
});

describe('the key of a character', () => {
	test('is a US keyboard’s, with Shift where it needs it', () => {
		expect(keyOf('a')).toEqual({key: {key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a'}, shift: false});
		expect(keyOf('Q')).toEqual({key: {key: 'Q', code: 'KeyQ', windowsVirtualKeyCode: 81, text: 'Q'}, shift: true});
		expect(keyOf('7')).toMatchObject({key: {code: 'Digit7', windowsVirtualKeyCode: 55}, shift: false});
		expect(keyOf('(')).toMatchObject({key: {code: 'Digit9', windowsVirtualKeyCode: 57}, shift: true});
		expect(keyOf(')')).toMatchObject({key: {code: 'Digit0', windowsVirtualKeyCode: 48}, shift: true});
		expect(keyOf('.')).toMatchObject({key: {code: 'Period', windowsVirtualKeyCode: 190}, shift: false});
		expect(keyOf('?')).toMatchObject({key: {code: 'Slash', windowsVirtualKeyCode: 191}, shift: true});
		expect(keyOf(' ')).toMatchObject({key: {code: 'Space', windowsVirtualKeyCode: 32, text: ' '}, shift: false});
	});

	test('is none for what no key types alone', () => {
		expect(keyOf('é')).toBeNull();
		expect(keyOf('☕')).toBeNull();
		expect(keyOf('\n')).toBeNull();
		expect(keyOf('\t')).toBeNull();
	});
});

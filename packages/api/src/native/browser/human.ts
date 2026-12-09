import {setTimeout as sleep} from 'node:timers/promises';

/**
 * How a person's hand moves the mouse and presses keys, for an agent's steps (act.ts) to go as
 * theirs do: a mouse that travels to where it clicks along a bowed path, easing in and out, and
 * lands somewhere in the element rather than its exact middle; keys pressed one by one, each held
 * a moment, at a typist's uneven pace. Sites watching how a sign-in form is filled in take a mouse
 * that jumps or text that arrives without keys for a bot's.
 */

/** A point of the window, in whole pixels, as a mouse gives them. */
export type Point = {x: number; y: number};

/** The window's size, which the mouse stays within. */
export type Size = {width: number; height: number};

/** A random number from `min` to `max`, more often near their middle, as a hand's timing and aim are. */
export function around(min: number, max: number): number {
	return min + ((Math.random() + Math.random()) / 2) * (max - min);
}

/** Waits a random while from `min` to `max` ms. */
export async function pause(min: number, max: number): Promise<void> {
	await sleep(around(min, max));
}

function within(point: Point, size: Size): Point {
	return {x: Math.min(Math.max(Math.round(point.x), 0), size.width - 1), y: Math.min(Math.max(Math.round(point.y), 0), size.height - 1)};
}

/** Where the mouse is taken to have been, not known: somewhere a short way from `to`, in the window. */
export function nearby(to: Point, size: Size): Point {
	const angle = Math.random() * 2 * Math.PI;
	const distance = around(80, 260);
	return within({x: to.x + Math.cos(angle) * distance, y: to.y + Math.sin(angle) * distance}, size);
}

/**
 * The points the mouse goes through from `from` to `to`, `to` last: more of them the farther it goes,
 * slow at the start and the end, bowed to one side, in the window.
 */
export function mousePath(from: Point, to: Point, size: Size): Point[] {
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	const distance = Math.hypot(dx, dy);
	const steps = Math.round(Math.min(Math.max(distance / 20, 12), 30));
	// How far the path bows from the straight line, at its middle, to one side or the other.
	const bow = (Math.random() < 0.5 ? -1 : 1) * around(0.03, 0.12) * Math.min(distance, 500);
	const across = distance === 0 ? {x: 0, y: 0} : {x: -dy / distance, y: dx / distance};
	const points: Point[] = [];
	for (let step = 1; step < steps; step++) {
		const t = step / steps;
		const eased = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
		const off = Math.sin(Math.PI * t) * bow;
		const point = within({x: from.x + dx * eased + across.x * off, y: from.y + dy * eased + across.y * off}, size);
		const last = points.at(-1);
		if (last === undefined || last.x !== point.x || last.y !== point.y) {
			points.push(point);
		}
	}
	return [...points, to];
}

/** A key as the browser is told of it: what it is, where it is on the keyboard, and what it types, if anything. */
export type Key = {key: string; code: string; windowsVirtualKeyCode: number; text?: string};

export const ENTER: Key = {key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r'};
export const BACKSPACE: Key = {key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8};
export const ARROW_DOWN: Key = {key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40};
export const ARROW_UP: Key = {key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38};
export const CONTROL: Key = {key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17};
export const SHIFT: Key = {key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16};
export const SELECT_ALL: Key = {key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65};

/** What the browser is told a modifier held is, as `modifiers`. */
export const CONTROL_HELD = 2;
export const SHIFT_HELD = 8;

// The keys of a US keyboard besides letters and digits: each one's code and key code, and what it
// types without Shift and with it.
const SYMBOLS: Array<[code: string, keyCode: number, plain: string, shifted: string]> = [
	['Minus', 189, '-', '_'],
	['Equal', 187, '=', '+'],
	['BracketLeft', 219, '[', '{'],
	['BracketRight', 221, ']', '}'],
	['Backslash', 220, '\\', '|'],
	['Semicolon', 186, ';', ':'],
	['Quote', 222, "'", '"'],
	['Comma', 188, ',', '<'],
	['Period', 190, '.', '>'],
	['Slash', 191, '/', '?'],
	['Backquote', 192, '`', '~'],
];

const SHIFTED_DIGITS = ')!@#$%^&*(';

/** The key of a US keyboard that types `char`, and whether Shift is held for it; null for a character no key types. */
export function keyOf(char: string): {key: Key; shift: boolean} | null {
	if (/^[a-z]$/.test(char)) {
		return {key: {key: char, code: `Key${char.toUpperCase()}`, windowsVirtualKeyCode: char.toUpperCase().charCodeAt(0), text: char}, shift: false};
	}
	if (/^[A-Z]$/.test(char)) {
		return {key: {key: char, code: `Key${char}`, windowsVirtualKeyCode: char.charCodeAt(0), text: char}, shift: true};
	}
	if (/^[0-9]$/.test(char)) {
		return {key: {key: char, code: `Digit${char}`, windowsVirtualKeyCode: char.charCodeAt(0), text: char}, shift: false};
	}
	if (char === ' ') {
		return {key: {key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' '}, shift: false};
	}
	const digit = SHIFTED_DIGITS.indexOf(char);
	if (digit !== -1) {
		return {key: {key: char, code: `Digit${digit}`, windowsVirtualKeyCode: 48 + digit, text: char}, shift: true};
	}
	const symbol = SYMBOLS.find(([, , plain, shifted]) => plain === char || shifted === char);
	if (symbol === undefined) {
		return null;
	}
	const [code, windowsVirtualKeyCode, plain] = symbol;
	return {key: {key: char, code, windowsVirtualKeyCode, text: char}, shift: char !== plain};
}

import {describe, expect, test} from 'bun:test';

import {inputCommand, typedAddress} from './live-view';

// What the person does in the live view, as the browser is told it.
describe('the live view’s input', () => {
	test('a press, a move and a wheel are mouse events where they were, a button held pressing as a real mouse’s does', () => {
		expect(inputCommand({type: 'mouse', action: 'down', x: 200, y: 100, button: 'left', buttons: 1, clicks: 2, modifiers: 8})).toEqual({
			method: 'Input.dispatchMouseEvent',
			params: {type: 'mousePressed', x: 200, y: 100, button: 'left', buttons: 1, clickCount: 2, modifiers: 8, force: 0.5},
		});
		expect(inputCommand({type: 'mouse', action: 'move', x: 5, y: 6, button: 'none', buttons: 0, clicks: 0, modifiers: 0})?.params).toEqual({
			type: 'mouseMoved',
			x: 5,
			y: 6,
			button: 'none',
			buttons: 0,
			clickCount: 0,
			modifiers: 0,
		});
		expect(inputCommand({type: 'mouse', action: 'move', x: 7, y: 6, button: 'left', buttons: 1, clicks: 0, modifiers: 0})?.params).toMatchObject({type: 'mouseMoved', force: 0.5});
		expect(inputCommand({type: 'mouse', action: 'up', x: 7, y: 6, button: 'left', buttons: 0, clicks: 1, modifiers: 0})?.params).not.toHaveProperty('force');
		expect(inputCommand({type: 'wheel', x: 5, y: 6, deltaX: 0, deltaY: 120, modifiers: 0})).toEqual({
			method: 'Input.dispatchMouseEvent',
			params: {type: 'mouseWheel', x: 5, y: 6, deltaX: 0, deltaY: 120, modifiers: 0},
		});
	});

	test('a key that types goes down with its text; one that doesn’t, raw; and each comes up', () => {
		expect(inputCommand({type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0})).toEqual({
			method: 'Input.dispatchKeyEvent',
			params: {type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 0, text: 'a', unmodifiedText: 'a'},
		});
		expect(inputCommand({type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2})?.params).toMatchObject({type: 'rawKeyDown', modifiers: 2});
		expect(inputCommand({type: 'key', action: 'up', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0})).toEqual({
			method: 'Input.dispatchKeyEvent',
			params: {type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0},
		});
	});

	test('text pasted or composed is put in whole; going somewhere is the page’s to do', () => {
		expect(inputCommand({type: 'text', text: 'hunter2'})).toEqual({method: 'Input.insertText', params: {text: 'hunter2'}});
		expect(inputCommand({type: 'history', action: 'back'})).toBeNull();
		expect(inputCommand({type: 'go', url: 'shop.example.com'})).toBeNull();
	});
});

describe('an address typed into the live view', () => {
	test('is a web page’s, over https where it says no scheme', () => {
		expect(typedAddress(' shop.example.com/orders ')).toBe('https://shop.example.com/orders');
		expect(typedAddress('http://shop.example.com/')).toBe('http://shop.example.com/');
		expect(typedAddress('https://accounts.example.com/sign-in?next=/')).toBe('https://accounts.example.com/sign-in?next=/');
	});

	test('is nothing where it isn’t a web page’s', () => {
		expect(typedAddress('javascript:alert(1)')).toBeNull();
		expect(typedAddress('file:///etc/passwd')).toBeNull();
		expect(typedAddress('chrome://settings')).toBeNull();
		expect(typedAddress('not an address at all')).toBeNull();
	});
});

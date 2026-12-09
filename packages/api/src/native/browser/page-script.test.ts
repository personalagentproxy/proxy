import {beforeEach, describe, expect, test} from 'bun:test';
import {Window} from 'happy-dom';

import {CHOOSE, CHOSEN_AT, DESCRIBE, FIELD, LIST_OF, PLAN, SELECT_CONTENT, WHERE_HIT} from './page-script';

/**
 * Our script as the page's world runs it, in a page of happy-dom's: each function made from the
 * text the browser is sent, and called with `this` an element of the page.
 */

const window = new Window({url: 'https://shop.example.com/'});
const document = window.document;

// What a browser has and happy-dom hasn't: an option's label, its label attribute, else its text;
// and how many options a list shows in the page, its size attribute, else none.
Object.defineProperty(window.HTMLOptionElement.prototype, 'label', {
	get(this: InstanceType<typeof window.HTMLOptionElement>) {
		return this.getAttribute('label') ?? this.text;
	},
});
Object.defineProperty(window.HTMLSelectElement.prototype, 'size', {
	get(this: InstanceType<typeof window.HTMLSelectElement>) {
		return Number(this.getAttribute('size') ?? 0);
	},
});

type Element = InstanceType<typeof window.Element>;
type Arg = Element | string | number;
// What our script answers: what it read of the page, or an element of it.
type Answer = string | number | boolean | object | null | undefined;

// The function of the text, called on the element with the args.
function call(declaration: string, element: Element, ...args: Arg[]): Answer {
	const made: {call: (self: Element, ...rest: Arg[]) => Answer} = new Function('document', 'window', 'getComputedStyle', 'Event', `return ${declaration}`)(
		document,
		window,
		window.getComputedStyle.bind(window),
		window.Event,
	);
	return made.call(element, ...args);
}

// The page's element of the id, of the kind given where one is.
function byId(id: string): Element;
function byId<Kind extends Element>(id: string, kind: abstract new () => Kind): Kind;
function byId(id: string, kind: abstract new () => Element = window.Element): Element {
	const found = document.getElementById(id);
	if (!(found instanceof kind)) {
		throw new Error(`No #${id} of its kind in the page`);
	}
	return found;
}

beforeEach(() => {
	document.body.innerHTML = '';
});

describe('describe', () => {
	test('says what the element is, and a paragraph of an editor is a part of it', () => {
		document.body.innerHTML = `
			<input id="name" type="text">
			<input id="agree" type="checkbox" disabled>
			<input id="code" type="text" readonly>
			<div id="editor" contenteditable="true"><p id="line">Hello</p></div>`;
		expect(call(DESCRIBE, byId('name'))).toEqual({kind: 'element', connected: true, topFrame: true, disabled: false, field: true, part: false, readOnly: false});
		expect(call(DESCRIBE, byId('agree'))).toMatchObject({disabled: true, field: false});
		expect(call(DESCRIBE, byId('code'))).toMatchObject({field: true, readOnly: true});
		expect(call(DESCRIBE, byId('editor'))).toMatchObject({field: true, part: false});
		expect(call(DESCRIBE, byId('line'))).toMatchObject({field: true, part: true});

		const gone = byId('name');
		gone.remove();
		expect(call(DESCRIBE, gone)).toMatchObject({connected: false});
	});
});

describe('whereHit', () => {
	test('is on the element where the hit is it, in it, holds it or is a label of it; covered where something else is', () => {
		document.body.innerHTML = `
			<label id="label" for="name">Name</label>
			<div id="box"><input id="name" type="text"><span id="other"></span></div>
			<button id="button"><span id="inner">Go</span></button>`;
		expect(call(WHERE_HIT, byId('button'), byId('inner'))).toBe('on');
		expect(call(WHERE_HIT, byId('inner'), byId('button'))).toBe('on');
		expect(call(WHERE_HIT, byId('name'), byId('label'))).toBe('on');
		expect(call(WHERE_HIT, byId('name'), byId('other'))).toBe('covered');
	});
});

describe('field and selectContent', () => {
	test('say whether a field has the focus and holds anything, and select what it holds', () => {
		document.body.innerHTML = `<input id="name" type="text" value="Dana"><div id="editor" contenteditable="true">Notes</div>`;
		const name = byId('name', window.HTMLInputElement);
		expect(call(FIELD, name)).toEqual({focused: false, filled: true});
		name.focus();
		expect(call(FIELD, name)).toEqual({focused: true, filled: true});

		call(SELECT_CONTENT, name);
		expect([name.selectionStart, name.selectionEnd]).toEqual([0, 4]);

		const editor = byId('editor');
		call(SELECT_CONTENT, editor);
		expect(window.getSelection()?.toString()).toBe('Notes');
	});
});

describe('plan', () => {
	function list(html: string, attributes = '') {
		document.body.innerHTML = `<select id="list" ${attributes}>${html}</select>`;
		return byId('list', window.HTMLSelectElement);
	}

	const fruit = `<option>Apple</option><option>Banana</option><option value="bb">Blueberry</option><option>Cherry</option>`;

	test('of what is no list, a disabled one, or an option it hasn’t or that is disabled, says so', () => {
		document.body.innerHTML = '<div id="menu"></div>';
		expect(call(PLAN, byId('menu'), 'Apple')).toEqual({kind: 'notList'});
		expect(call(PLAN, list(fruit, 'disabled'), 'Apple')).toEqual({kind: 'disabled'});
		expect(call(PLAN, list(fruit), 'Durian')).toEqual({kind: 'missing', options: ['Apple', 'Banana', 'Blueberry', 'Cherry']});
		expect(call(PLAN, list('<option>Apple</option><option disabled>Banana</option>'), 'Banana')).toEqual({kind: 'optionDisabled', label: 'Banana'});
		expect(call(PLAN, list('<option>Apple</option><optgroup disabled><option>Banana</option></optgroup>'), 'Banana')).toEqual({kind: 'optionDisabled', label: 'Banana'});
	});

	test('finds the option by its label, its value, or its label in another case, and does nothing where it is chosen', () => {
		expect(call(PLAN, list(fruit), 'Apple')).toEqual({kind: 'chosen', label: 'Apple'});
		expect(call(PLAN, list(fruit), 'bb')).toMatchObject({kind: 'keys', label: 'Blueberry', index: 2});
		expect(call(PLAN, list(fruit), 'cherry')).toMatchObject({kind: 'keys', label: 'Cherry', index: 3});
	});

	test('counts the arrow keys past the options the keyboard skips, down or up', () => {
		const options = `<option>A</option><option disabled>B</option><option hidden>C</option><option style="display: none">D</option><optgroup style="display: none"><option>E</option></optgroup><option>F</option>`;
		expect(call(PLAN, list(options), 'F')).toMatchObject({kind: 'keys', steps: 1});

		const chosen = list(options);
		chosen.selectedIndex = 5;
		expect(call(PLAN, chosen, 'A')).toMatchObject({kind: 'keys', steps: -1});
	});

	test('types the shortest start of the label that the list’s type-ahead lands on the option by', () => {
		// "b" goes on from Apple to Banana; "bl", from Banana on, to Blueberry.
		expect(call(PLAN, list(fruit), 'Blueberry')).toMatchObject({steps: 2, typed: 'Bl'});
		expect(call(PLAN, list(fruit), 'Banana')).toMatchObject({steps: 1, typed: 'B'});

		// The same letter again goes on to the next option starting with it.
		const repeats = list('<option>Other</option><option>aa</option><option>ab</option>');
		expect(call(PLAN, repeats, 'ab')).toMatchObject({typed: 'ab'});

		// Two options of one label: the second is never landed on by typing.
		expect(call(PLAN, list('<option>Other</option><option>Same</option><option>Same</option>'), 'Same')).toMatchObject({index: 1, typed: 'S'});
		const twice = list('<option>Other</option><option value="1">Same</option><option value="2">Same</option>');
		expect(call(PLAN, twice, '2')).toMatchObject({index: 2, typed: null});

		// Disabled options are passed over.
		expect(call(PLAN, list('<option>Other</option><option disabled>Blue</option><option>Black</option>'), 'Black')).toMatchObject({steps: 1, typed: 'B'});
	});

	test('leaves a list showing its options in the page, or an option the keyboard never stops on, to our script', () => {
		expect(call(PLAN, list(fruit, 'multiple'), 'Banana')).toEqual({kind: 'byScript', label: 'Banana'});
		expect(call(PLAN, list(fruit, 'size="3"'), 'Banana')).toEqual({kind: 'byScript', label: 'Banana'});
		expect(call(PLAN, list('<option>Apple</option><option hidden>Banana</option>'), 'Banana')).toEqual({kind: 'byScript', label: 'Banana'});
		expect(call(PLAN, list('<option>Apple</option><option style="display: none">Banana</option>'), 'Banana')).toEqual({kind: 'byScript', label: 'Banana'});
	});
});

describe('listOf, chosenAt and choose', () => {
	test('find the list of an option, say whether an option is chosen, and choose one with the list’s events', () => {
		document.body.innerHTML = `<select id="list"><option>Apple</option><option id="banana">Banana</option></select>`;
		const list = byId('list');
		expect(call(LIST_OF, byId('banana'))).toBe(list);
		expect(call(LIST_OF, list)).toBe(list);
		expect(call(CHOSEN_AT, list, 1)).toBe(false);

		const events: string[] = [];
		list.addEventListener('input', () => events.push('input'));
		list.addEventListener('change', () => events.push('change'));
		expect(call(CHOOSE, list, 'Banana')).toEqual({kind: 'chosen'});
		expect(call(CHOSEN_AT, list, 1)).toBe(true);
		expect(events).toEqual(['input', 'change']);

		expect(call(CHOOSE, list, 'Durian')).toEqual({kind: 'missing', options: ['Apple', 'Banana']});
	});
});

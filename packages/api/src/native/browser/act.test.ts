import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';

import type {AxNode} from './outline';

/**
 * Acting on a ref, in a stand-in browser: its CDP answers from a small page of elements, each with
 * its role and name, what it is in, and what the page's own script says of it, and records what was
 * sent; reading the page after (page.ts readPage) answers with a line saying it was read.
 */

const SITE = 'shop.example.com';

// An element of the stand-in page, by its ref, the backendDOMNodeId.
type FakeElement = {
	role: string;
	name: string;
	parent?: number;
	connected?: boolean;
	topFrame?: boolean;
	disabled?: boolean;
	field?: boolean;
	readOnly?: boolean;
	// No box: display none, or not rendered.
	hidden?: boolean;
	// What a click at its middle lands on, where not itself, and where that is from it.
	landsOn?: number;
	where?: 'on' | 'frame' | 'covered';
	// The buttons of its form, by ref; its options, as a list.
	submitButtons?: number[];
	options?: Array<{label: string; value: string; disabled?: boolean}>;
};

let elements = new Map<number, FakeElement>();
let at = 'https://shop.example.com/cart';
// The page's headings, as the accessibility tree has them.
let headings: string[] = [];
// What a press starts: nothing, a page in the tab, or a new tab.
let starts: 'none' | 'navigation' | 'tab' = 'none';
const sent: Array<[string, Record<string, unknown>]> = [];
const waited: string[] = [];

function refOf(objectId: unknown): number {
	return Number(String(objectId).replace(/^obj-/, ''));
}

function element(ref: number): FakeElement {
	const found = elements.get(ref);
	if (found === undefined) {
		throw new Error('No node with given id found');
	}
	return found;
}

// The element and what it is in, as the accessibility tree has them.
function chainOf(ref: number): AxNode[] {
	const nodes: AxNode[] = [];
	for (let current: number | undefined = ref; current !== undefined; current = elements.get(current)?.parent) {
		const found = element(current);
		const parent = found.parent === undefined ? {} : {parentId: `ax-${found.parent}`};
		nodes.push({nodeId: `ax-${current}`, ignored: false, role: {type: 'role', value: found.role}, name: {type: 'computedString', value: found.name}, backendDOMNodeId: current, ...parent});
	}
	return nodes;
}

// What the page's own script, the function named `name`, answers of the element.
function script(name: string, ref: number, args: Array<{value?: string; objectId?: string}>): Record<string, unknown> {
	const found = element(ref);
	if (name === 'describe') {
		const {connected = true, topFrame = true, disabled = false, field = false, readOnly = false} = found;
		return {result: {value: {kind: 'element', connected, topFrame, disabled, field, readOnly}}};
	}
	if (name === 'whereHit') {
		return {result: {value: found.where ?? 'on'}};
	}
	if (name === 'landedOn') {
		return {result: {objectId: `obj-${ref}`}};
	}
	if (name === 'submitButtons') {
		return {result: {objectId: `list-${ref}`}};
	}
	if (name === 'choose') {
		const wanted = args[0]?.value ?? '';
		const options = found.options;
		if (options === undefined) {
			return {result: {value: {kind: 'notList'}}};
		}
		const option = options.find((candidate) => candidate.label === wanted || candidate.value === wanted);
		if (option === undefined) {
			return {result: {value: {kind: 'missing', options: options.map((candidate) => candidate.label)}}};
		}
		return {result: {value: option.disabled ? {kind: 'optionDisabled', label: option.label} : {kind: 'chosen', label: option.label}}};
	}
	return {result: {}};
}

function answer(method: string, params: Record<string, unknown>): Record<string, unknown> {
	if (method === 'DOM.resolveNode') {
		element(Number(params.backendNodeId));
		return {object: {objectId: `obj-${String(params.backendNodeId)}`}};
	}
	if (method === 'Runtime.callFunctionOn') {
		const name = /^function (\w+)/.exec(String(params.functionDeclaration))?.[1] ?? '';
		return script(name, refOf(params.objectId), (params.arguments as Array<{value?: string}> | undefined) ?? []);
	}
	if (method === 'Runtime.getProperties') {
		const buttons = element(Number(String(params.objectId).replace(/^list-/, ''))).submitButtons ?? [];
		return {result: [...buttons.map((button, index) => ({name: String(index), value: {objectId: `obj-${button}`}})), {name: 'length', value: {}}]};
	}
	if (method === 'DOM.scrollIntoViewIfNeeded' || method === 'DOM.getContentQuads' || method === 'DOM.focus') {
		if (element(Number(params.backendNodeId)).hidden) {
			throw new Error('Node does not have a layout object');
		}
		return {quads: [[10, 20, 110, 20, 110, 40, 10, 40]]};
	}
	if (method === 'Page.getLayoutMetrics') {
		return {cssLayoutViewport: {pageX: 0, pageY: 100, clientWidth: 1000, clientHeight: 700}};
	}
	if (method === 'DOM.getNodeForLocation') {
		const clicked = sent.findLast(([earlier]) => earlier === 'DOM.getContentQuads')?.[1].backendNodeId;
		return {backendNodeId: elements.get(Number(clicked))?.landsOn ?? clicked};
	}
	if (method === 'DOM.describeNode') {
		return {node: {backendNodeId: refOf(params.objectId)}};
	}
	if (method === 'Accessibility.getPartialAXTree') {
		return {nodes: chainOf(params.objectId === undefined ? Number(params.backendNodeId) : refOf(params.objectId))};
	}
	if (method === 'DOM.getDocument') {
		return {root: {nodeId: 1}};
	}
	if (method === 'Accessibility.queryAXTree') {
		return {nodes: headings.map((name, index) => ({nodeId: `h-${index}`, ignored: false, role: {type: 'role', value: 'heading'}, name: {type: 'computedString', value: name}}))};
	}
	return {};
}

const cdp = {
	send: async (method: string, params: Record<string, unknown> = {}) => {
		sent.push([method, params]);
		return answer(method, params);
	},
	detach: async () => undefined,
};

const newTab = {url: () => 'https://shop.example.com/help', waitForLoadState: async (state: string) => void waited.push(`tab ${state}`)};

const page = {
	url: () => at,
	waitForLoadState: async (state: string) => void waited.push(`page ${state}`),
	waitForEvent: (event: string) => {
		if (event === 'request') {
			return starts === 'navigation' ? Promise.resolve({}) : Promise.reject(new Error('Timeout'));
		}
		return Promise.resolve().then(() => void waited.push(`page ${event}`));
	},
};

const newCDPSession = mock(async () => cdp);

const context = {
	pages: () => [page],
	newCDPSession,
	waitForEvent: () => (starts === 'tab' ? Promise.resolve(newTab) : Promise.reject(new Error('Timeout'))),
} as never;

const realPage = await import('./page');
const readPage = mock(async (): Promise<Result<string, ApiError>> => Ok('Page: read after'));
mock.module('./page', () => ({...realPage, readPage}));

const {act} = await import('./act');

// What was sent to the page by input: the mouse, the keys and text.
function input(): Array<[string, Record<string, unknown>]> {
	return sent.filter(([method]) => method.startsWith('Input.'));
}

function message(result: Result<string, ApiError | {kind: 'refused'; message: string}>): string {
	const error = result.unwrapErr();
	return 'message' in error && error.message !== undefined ? error.message : error.kind;
}

beforeEach(() => {
	mock.clearAllMocks();
	at = 'https://shop.example.com/cart';
	headings = [];
	starts = 'none';
	sent.length = 0;
	waited.length = 0;
	elements = new Map<number, FakeElement>([
		[1, {role: 'RootWebArea', name: 'Cart'}],
		[2, {role: 'form', name: 'Checkout', parent: 1}],
		[10, {role: 'checkbox', name: 'Gift wrap', parent: 2}],
		[11, {role: 'textbox', name: 'Search', parent: 1, field: true}],
		[
			12,
			{
				role: 'combobox',
				name: 'Size',
				parent: 2,
				options: [
					{label: 'Small', value: 's'},
					{label: 'Large', value: 'l'},
					{label: 'Sold out', value: 'x', disabled: true},
				],
			},
		],
		[13, {role: 'button', name: 'Proceed to checkout', parent: 2}],
	]);
});

describe('a click', () => {
	test('scrolls the element into view, clicks its middle with the mouse, and answers with the page after', async () => {
		expect((await act(context, SITE, {kind: 'click', ref: 10})).unwrap()).toBe('Page: read after');

		expect(sent.find(([method]) => method === 'DOM.scrollIntoViewIfNeeded')?.[1]).toEqual({backendNodeId: 10});
		// Hit-tested where the page is, scrolled; clicked where the window shows it.
		expect(sent.find(([method]) => method === 'DOM.getNodeForLocation')?.[1]).toMatchObject({x: 60, y: 130});
		expect(input()).toEqual([
			['Input.dispatchMouseEvent', {type: 'mouseMoved', x: 60, y: 30}],
			['Input.dispatchMouseEvent', {type: 'mousePressed', x: 60, y: 30, button: 'left', buttons: 1, clickCount: 1}],
			['Input.dispatchMouseEvent', {type: 'mouseReleased', x: 60, y: 30, button: 'left', buttons: 0, clickCount: 1}],
		]);
		expect(readPage).toHaveBeenCalledWith(context, SITE, 1);
	});

	test('that opens a page waits for its document, then for it to settle; one that opens a tab, for the tab’s', async () => {
		starts = 'navigation';
		expect((await act(context, SITE, {kind: 'click', ref: 13})).isOk()).toBe(true);
		expect(waited).toContain('page domcontentloaded');
		expect(waited.at(-1)).toBe('page networkidle');

		waited.length = 0;
		starts = 'tab';
		expect((await act(context, SITE, {kind: 'click', ref: 13})).isOk()).toBe(true);
		expect(waited.slice(-2)).toEqual(['tab domcontentloaded', 'tab networkidle']);
	});

	test('on what is no longer in the page, or not in its own frame, says to read it again, and clicks nothing', async () => {
		elements.set(14, {role: 'link', name: 'Old', connected: false});
		elements.set(15, {role: 'button', name: 'In a frame', topFrame: false});
		for (const ref of [99, 14, 15]) {
			const result = await act(context, SITE, {kind: 'click', ref});
			expect(result.unwrapErr()).toMatchObject({kind: 'validation_error'});
			expect(message(result)).toBe(
				`[ref=${ref}] is not in the page any more: the page changed since it was answered with, or the ref is of an older answer. Read the page again with browser_read and use a ref of that answer.`,
			);
		}
		expect(input()).toEqual([]);
		expect(readPage).not.toHaveBeenCalled();
	});

	test('on what isn’t shown, or is disabled, says so, and clicks nothing', async () => {
		elements.set(14, {role: 'button', name: 'More', hidden: true});
		elements.set(15, {role: 'button', name: 'Continue', disabled: true});

		expect(message(await act(context, SITE, {kind: 'click', ref: 14}))).toStartWith('[ref=14] is in the page but not shown');
		expect(message(await act(context, SITE, {kind: 'click', ref: 15}))).toStartWith('[ref=15] is disabled');
		expect(input()).toEqual([]);
	});

	test('on what something else is over says what covers it, and one that would land in a frame says so, clicking nothing', async () => {
		elements.set(20, {role: 'dialog', name: 'We use cookies', parent: 1});
		elements.set(21, {role: 'generic', name: '', parent: 20});
		elements.set(10, {...elements.get(10)!, landsOn: 21, where: 'covered'});
		expect(message(await act(context, SITE, {kind: 'click', ref: 10}))).toBe(
			'[ref=10] is covered where it would be clicked by dialog “We use cookies” [ref=20]: a dialog, banner or menu may be open over it. Deal with that first, then read the page again with browser_read.',
		);

		elements.set(10, {...elements.get(10)!, landsOn: undefined, where: 'frame'});
		expect(message(await act(context, SITE, {kind: 'click', ref: 10}))).toBe('A click on [ref=10] would land in an embedded frame, which is neither read nor clicked in here.');
		expect(input()).toEqual([]);
	});

	test('off the site does nothing, saying where the browser is', async () => {
		at = 'https://login.other.test/sso';
		expect(message(await act(context, SITE, {kind: 'click', ref: 10}))).toBe(
			'Nothing was done. The browser is at https://login.other.test/sso, which is not a page of shop.example.com, so nothing of it is shown. Open a page of shop.example.com with browser_open to go on.',
		);
		expect(newCDPSession).not.toHaveBeenCalled();
	});
});

describe('the stop before paying', () => {
	test('refuses a click on what pays, pressing nothing', async () => {
		elements.set(30, {role: 'button', name: 'Place your order', parent: 2});
		const result = await act(context, SITE, {kind: 'click', ref: 30});

		expect(result.unwrapErr()).toEqual({
			kind: 'refused',
			message:
				'Nothing was pressed: “Place your order” would pay, place an order or send money, which only the person does, themselves, on shop.example.com. Stop here and hand them the browser with browser_hand_over, its reason saying what is ready for them to finish, such as what is in the cart and its total.',
		});
		expect(input()).toEqual([]);
		expect(readPage).not.toHaveBeenCalled();
	});

	test('refuses a click on what holds a pay button, by what the click would land on', async () => {
		elements.set(30, {role: 'generic', name: '', parent: 2, landsOn: 32});
		elements.set(31, {role: 'button', name: 'Buy now', parent: 30});
		elements.set(32, {role: 'StaticText', name: 'Buy now', parent: 31});

		expect((await act(context, SITE, {kind: 'click', ref: 30})).unwrapErr()).toMatchObject({kind: 'refused', message: expect.stringContaining('“Buy now” would pay')});
		expect(input()).toEqual([]);
	});

	test('refuses a click that lands on a pay button over what was meant', async () => {
		elements.set(30, {role: 'button', name: 'Pay $45.00', parent: 1});
		elements.set(10, {...elements.get(10)!, landsOn: 30, where: 'covered'});

		expect((await act(context, SITE, {kind: 'click', ref: 10})).unwrapErr()).toMatchObject({kind: 'refused', message: expect.stringContaining('“Pay $45.00” would pay')});
		expect(input()).toEqual([]);
	});

	test('refuses a bare Confirm on a page about paying, by its address or its headings, and lets it be pressed elsewhere', async () => {
		// A page whose own name and form say nothing of paying.
		elements.set(1, {role: 'RootWebArea', name: 'Shop'});
		elements.set(30, {role: 'button', name: 'Confirm', parent: 1});
		elements.set(31, {role: 'button', name: 'Check payment', parent: 1});

		at = 'https://shop.example.com/checkout';
		headings = ['Payment'];
		expect((await act(context, SITE, {kind: 'click', ref: 31})).isOk()).toBe(true);
		const refused = await act(context, SITE, {kind: 'click', ref: 30});
		expect(refused.unwrapErr()).toMatchObject({kind: 'refused', message: expect.stringContaining('Nothing was pressed: “Confirm”, on a page about paying, may pay')});

		at = 'https://shop.example.com/step/4';
		expect((await act(context, SITE, {kind: 'click', ref: 30})).unwrapErr()).toMatchObject({kind: 'refused'});

		headings = ['Change your email'];
		expect((await act(context, SITE, {kind: 'click', ref: 30})).isOk()).toBe(true);
		expect(input()).toHaveLength(6);
	});

	test('refuses Enter in a field on a page about paying whose form a bare Confirm submits', async () => {
		elements.set(1, {role: 'RootWebArea', name: 'Shop'});
		elements.set(2, {role: 'form', name: 'Your details', parent: 1});
		elements.set(40, {role: 'textbox', name: 'Card holder', parent: 2, field: true, submitButtons: [41]});
		elements.set(41, {role: 'button', name: 'Confirm', parent: 2});

		at = 'https://shop.example.com/checkout';
		expect((await act(context, SITE, {kind: 'type', ref: 40, text: 'Dana', submit: true})).unwrapErr()).toMatchObject({
			kind: 'refused',
			message: expect.stringContaining('“Confirm”, on a page about paying'),
		});
		expect(input()).toEqual([]);

		at = 'https://shop.example.com/account';
		expect((await act(context, SITE, {kind: 'type', ref: 40, text: 'Dana', submit: true})).isOk()).toBe(true);
	});

	test('lets what leads on to paying be clicked', async () => {
		expect((await act(context, SITE, {kind: 'click', ref: 13})).isOk()).toBe(true);
		expect(input()).toHaveLength(3);
	});

	test('refuses Enter in a field of a form that a pay button submits, typing nothing; typing without Enter is fine', async () => {
		elements.set(40, {role: 'textbox', name: 'Gift card', parent: 2, field: true, submitButtons: [41]});
		elements.set(41, {role: 'button', name: 'Place order', parent: 2});

		const refused = await act(context, SITE, {kind: 'type', ref: 40, text: 'GIFT-1', submit: true});
		expect(refused.unwrapErr()).toEqual({
			kind: 'refused',
			message:
				'Nothing was typed: an Enter in [ref=40] may press a button of its form, and “Place order” would pay, place an order or send money, which only the person does, themselves, on shop.example.com. Stop here and hand them the browser with browser_hand_over, its reason saying what is ready for them to finish, such as what is in the cart and its total. Typing into it without submit is fine.',
		});
		expect(input()).toEqual([]);

		expect((await act(context, SITE, {kind: 'type', ref: 40, text: 'GIFT-1', submit: false})).isOk()).toBe(true);
		expect(input()).toEqual([['Input.insertText', {text: 'GIFT-1'}]]);
	});

	test('lets Enter be pressed in a form whose buttons don’t pay', async () => {
		elements.set(40, {role: 'searchbox', name: 'Search', parent: 2, field: true, submitButtons: [13]});
		expect((await act(context, SITE, {kind: 'type', ref: 40, text: 'socks', submit: true})).isOk()).toBe(true);
		expect(input().map(([method, params]) => `${method} ${String(params.type ?? params.text)}`)).toEqual(['Input.insertText socks', 'Input.dispatchKeyEvent keyDown', 'Input.dispatchKeyEvent keyUp']);
	});
});

describe('typing', () => {
	test('focuses the field, selects what it holds and types over it, and answers with the page after', async () => {
		expect((await act(context, SITE, {kind: 'type', ref: 11, text: 'blue socks', submit: false})).unwrap()).toBe('Page: read after');

		const steps = sent.map(([method, params]) => (method === 'Runtime.callFunctionOn' ? /^function (\w+)/.exec(String(params.functionDeclaration))?.[1] : method));
		expect(steps.slice(steps.indexOf('DOM.focus'))).toEqual(['DOM.focus', 'selectContent', 'Input.insertText']);
		expect(input()).toEqual([['Input.insertText', {text: 'blue socks'}]]);
	});

	test('with submit presses Enter after, as a person’s key', async () => {
		await act(context, SITE, {kind: 'type', ref: 11, text: 'blue socks', submit: true});
		expect(input().slice(1)).toEqual([
			['Input.dispatchKeyEvent', {type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r'}],
			['Input.dispatchKeyEvent', {type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13}],
		]);
	});

	test('nothing empties the field with a Backspace', async () => {
		await act(context, SITE, {kind: 'type', ref: 11, text: '', submit: false});
		expect(input().map(([, params]) => `${String(params.type)} ${String(params.key)}`)).toEqual(['rawKeyDown Backspace', 'keyUp Backspace']);
	});

	test('into what isn’t a field, is read-only, disabled or gone, says so, and types nothing', async () => {
		elements.set(14, {role: 'textbox', name: 'Order number', field: true, readOnly: true});
		elements.set(15, {role: 'textbox', name: 'Promo code', field: true, disabled: true});

		expect(message(await act(context, SITE, {kind: 'type', ref: 13, text: 'x', submit: false}))).toStartWith('[ref=13] is not a field that takes text');
		expect(message(await act(context, SITE, {kind: 'type', ref: 14, text: 'x', submit: false}))).toBe('[ref=14] is read-only: the page doesn’t let it be typed into.');
		expect(message(await act(context, SITE, {kind: 'type', ref: 15, text: 'x', submit: false}))).toStartWith('[ref=15] is disabled');
		expect(message(await act(context, SITE, {kind: 'type', ref: 99, text: 'x', submit: false}))).toStartWith('[ref=99] is not in the page any more');
		expect(input()).toEqual([]);
	});
});

describe('choosing an option', () => {
	test('chooses it by its label or value, in the page’s own script, and answers with the page after', async () => {
		expect((await act(context, SITE, {kind: 'select', ref: 12, option: 'Large'})).unwrap()).toBe('Page: read after');
		expect((await act(context, SITE, {kind: 'select', ref: 12, option: 's'})).isOk()).toBe(true);
		const chosen = sent.filter(([method, params]) => method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).startsWith('function choose'));
		expect(chosen.map(([, params]) => params.arguments)).toEqual([[{value: 'Large'}], [{value: 's'}]]);
		expect(input()).toEqual([]);
	});

	test('of an option it hasn’t, or one disabled, or in what is no list, says so', async () => {
		expect(message(await act(context, SITE, {kind: 'select', ref: 12, option: 'Medium'}))).toBe('[ref=12] has no option “Medium”: its options are “Small”, “Large”, “Sold out”.');
		expect(message(await act(context, SITE, {kind: 'select', ref: 12, option: 'Sold out'}))).toBe('The option “Sold out” of [ref=12] is disabled: the page doesn’t let it be chosen.');
		expect(message(await act(context, SITE, {kind: 'select', ref: 13, option: 'Large'}))).toStartWith('[ref=13] is not a list of options: for a menu the site draws itself, browser_click it');
		expect(readPage).not.toHaveBeenCalled();
	});
});

import {setTimeout as sleep} from 'node:timers/promises';

import {beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import type {Page} from 'playwright-core';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

import type {AxNode} from './outline';

/**
 * Acting on a ref, in a stand-in browser: its CDP answers from a small page of elements, each with
 * its role and name, what it is in, and what our script says of it, and records what was sent;
 * reading the page after (page.ts readPage) answers with a line saying it was read. A hand's
 * pauses take no time, and its aim is always the middle of where it may land.
 */

// An element of the stand-in page, by its ref, the backendDOMNodeId.
type FakeElement = {
	role: string;
	name: string;
	parent?: number;
	connected?: boolean;
	topFrame?: boolean;
	disabled?: boolean;
	field?: boolean;
	// As a field, whether it is part of an editor larger than it, as a paragraph of one.
	part?: boolean;
	readOnly?: boolean;
	// No box: display none, or not rendered.
	hidden?: boolean;
	// What a click at its middle lands on, where not itself, and where that is from it.
	landsOn?: number;
	where?: 'on' | 'frame' | 'covered';
	// Whether something the mouse opens on its way to it, as a menu on hovering, is over it once the mouse is there.
	coveredOnHover?: boolean;
	// Its options, as a list, the one chosen, whether it shows them in the page, whether keys fail to
	// choose one, the start of an option's label its type-ahead lands on it by, and whether the page
	// goes elsewhere as each key changes its choice.
	options?: Array<{label: string; value: string; disabled?: boolean}>;
	selected?: number;
	multiple?: boolean;
	keysFail?: boolean;
	typed?: Record<string, string>;
	goesOnEveryChoice?: boolean;
	// As a field: whether it holds anything, whether a click gives it the focus, and whether Ctrl+A selects what it holds.
	filled?: boolean;
	unfocusable?: boolean;
	keepsCtrlA?: boolean;
};

let elements = new Map<number, FakeElement>();
// What a press starts: nothing, a page in the tab, or a new tab, at once or, as Playwright hears of
// one over a browser far off, a while after the mouse is let go.
let starts: 'none' | 'navigation' | 'tab' | 'late tab' = 'none';
// How long the browser takes to answer the mouse being pressed, and the mouse let go.
let pressMs = 0;
let letGo = Promise.withResolvers<void>();
const sent: Array<[string, Record<string, unknown>]> = [];
const waited: string[] = [];
// The element last aimed at, which keys go to, and whether what its field holds is selected.
let aimedAt = 0;
let selectedAll = false;
// Each test's tab a new one, so where the mouse was left in one is not where the next starts.
let tabs = 0;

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

// What our script, the function named `name`, answers of the element.
function script(name: string, ref: number, args: Array<{value?: string | number; objectId?: string}>): Record<string, unknown> {
	const found = element(ref);
	if (name === 'describe') {
		const {connected = true, topFrame = true, disabled = false, field = false, part = false, readOnly = false} = found;
		return {result: {value: {kind: 'element', connected, topFrame, disabled, field, part, readOnly}}};
	}
	if (name === 'whereHit') {
		const hovered = found.coveredOnHover === true && sent.some(([, params]) => params.type === 'mouseMoved');
		return {result: {value: hovered ? 'covered' : (found.where ?? 'on')}};
	}
	if (name === 'landedOn') {
		return {result: {objectId: `obj-${ref}`}};
	}
	if (name === 'field') {
		return {result: {value: {focused: !found.unfocusable, filled: found.filled ?? false}}};
	}
	if (name === 'selectContent') {
		selectedAll = true;
		return {result: {}};
	}
	if (name === 'listOf') {
		return {result: {objectId: `obj-${found.role === 'option' ? found.parent : ref}`}};
	}
	if (name === 'plan') {
		return {result: {value: plan(found, String(args[0]?.value))}};
	}
	if (name === 'choose') {
		const options = found.options ?? [];
		const wanted = String(args[0]?.value);
		const index = options.findIndex((candidate) => candidate.label === wanted || candidate.value === wanted);
		if (index < 0) {
			return {result: {value: {kind: 'missing', options: options.map((candidate) => candidate.label)}}};
		}
		found.selected = index;
		return {result: {value: {kind: 'chosen'}}};
	}
	if (name === 'chosenAt') {
		if (!found.keysFail) {
			found.selected = Number(args[0]?.value);
		}
		return {result: {value: !found.keysFail}};
	}
	return {result: {}};
}

// How the list's option is gone to, as our script plans it (page-script.test.ts has the real one): by
// the arrow keys past the options not disabled, or the start of its label where the list says one.
function plan(list: FakeElement, wanted: string): Record<string, unknown> {
	const options = list.options;
	if (options === undefined) {
		return {kind: 'notList'};
	}
	const index = options.findIndex((candidate) => candidate.label === wanted || candidate.value === wanted);
	const option = options[index];
	if (option === undefined) {
		return {kind: 'missing', options: options.map((candidate) => candidate.label)};
	}
	if (option.disabled) {
		return {kind: 'optionDisabled', label: option.label};
	}
	if (list.multiple) {
		return {kind: 'byScript', label: option.label};
	}
	const from = list.selected ?? 0;
	if (from === index) {
		return {kind: 'chosen', label: option.label};
	}
	const passed = index > from ? options.slice(from + 1, index + 1) : options.slice(index, from);
	const steps = passed.filter((candidate) => !candidate.disabled).length;
	return {kind: 'keys', label: option.label, index, steps: index > from ? steps : -steps, typed: list.typed?.[option.label] ?? null};
}

function answer(method: string, params: Record<string, unknown>): Record<string, unknown> {
	if (method === 'DOM.resolveNode') {
		element(Number(params.backendNodeId));
		return {object: {objectId: `obj-${String(params.backendNodeId)}`}};
	}
	if (method === 'Runtime.callFunctionOn') {
		const name = /^function (\w+)/.exec(String(params.functionDeclaration))?.[1] ?? '';
		return script(name, refOf(params.objectId), (params.arguments as Array<{value?: string | number}> | undefined) ?? []);
	}
	if (method === 'Page.getFrameTree') {
		return {frameTree: {frame: {id: 'main'}}};
	}
	if (method === 'Page.createIsolatedWorld') {
		return {executionContextId: 7};
	}
	if (method === 'Target.getTargetInfo') {
		return {targetInfo: {targetId: `tab-${tabs}`}};
	}
	if (method === 'DOM.scrollIntoViewIfNeeded' || method === 'DOM.getContentQuads' || method === 'DOM.focus') {
		const ref = params.objectId === undefined ? Number(params.backendNodeId) : refOf(params.objectId);
		if (element(ref).hidden) {
			throw new Error('Node does not have a layout object');
		}
		aimedAt = ref;
		// Each element a row of its own, 100 by 20 pixels: ref 10's from (10, 20).
		const top = 20 + (ref % 10) * 50;
		return {quads: [[10, top, 110, top, 110, top + 20, 10, top + 20]]};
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
		return {nodes: chainOf(Number(params.backendNodeId))};
	}
	if (method === 'DOM.getDocument') {
		return {root: {nodeId: 1}};
	}
	return {};
}

// What the task's tab is told of each request it makes: the page going elsewhere, in its own frame.
type Heard = {isNavigationRequest: () => boolean; frame: () => object};
const heard = new Set<(request: Heard) => void>();
const mainFrame = {};

const cdp = {
	send: async (method: string, params: Record<string, unknown> = {}) => {
		sent.push([method, params]);
		// A list that acts on every choice takes the page elsewhere as a key changes it.
		if (params.type === 'keyUp' && elements.get(aimedAt)?.goesOnEveryChoice) {
			for (const listener of heard) {
				listener({isNavigationRequest: () => true, frame: () => mainFrame});
			}
		}
		if (params.type === 'mousePressed') {
			await sleep(pressMs);
		}
		if (params.type === 'mouseReleased') {
			letGo.resolve();
		}
		// Ctrl+A selects what the field holds, unless the page keeps it; Backspace then empties it.
		if (params.type === 'rawKeyDown' && params.key === 'a' && params.modifiers === 2 && !elements.get(aimedAt)?.keepsCtrlA) {
			selectedAll = true;
		}
		if (params.type === 'rawKeyDown' && params.key === 'Backspace' && selectedAll) {
			selectedAll = false;
			element(aimedAt).filled = false;
		}
		return answer(method, params);
	},
	detach: async () => undefined,
};

const newTab = {url: () => 'https://shop.example.com/help', waitForLoadState: async (state: string) => void waited.push(`tab ${state}`)};

const newCDPSession = mock(async () => cdp);

const context = {newCDPSession};

// The task's tab: what a press started in it, and the tab it opened, its own popup.
const page = {
	url: () => 'https://shop.example.com/cart',
	context: () => context,
	mainFrame: () => mainFrame,
	on: (_event: 'request', listener: (request: Heard) => void) => void heard.add(listener),
	off: (_event: 'request', listener: (request: Heard) => void) => void heard.delete(listener),
	waitForLoadState: async (state: string) => void waited.push(`page ${state}`),
	waitForEvent: (event: string, options?: {timeout?: number}) => {
		if (event === 'request') {
			return starts === 'navigation' ? Promise.resolve({}) : Promise.reject(new Error('Timeout'));
		}
		if (event === 'popup' && starts === 'late tab') {
			const timedOut = sleep(options?.timeout ?? 30_000, undefined, {ref: false}).then(() => Promise.reject(new Error('Timeout')));
			return Promise.race([letGo.promise.then(() => sleep(300, newTab)), timedOut]);
		}
		if (event === 'popup') {
			return starts === 'tab' ? Promise.resolve(newTab) : Promise.reject(new Error('Timeout'));
		}
		return Promise.resolve().then(() => void waited.push(`page ${event}`));
	},
} as never;

const realHuman = await import('./human');
mock.module('./human', () => ({...realHuman, pause: async () => undefined}));
const random = spyOn(Math, 'random');

const realPage = await import('./page');
const readPage = mock(async (): Promise<Result<string, ApiError>> => Ok('Page: read after'));
mock.module('./page', () => ({...realPage, readPage}));

const {act} = await import('./act');

// Recording the tab a step opened as the task's.
const keep = mock(async (_opened: Page): Promise<Result<void, ApiError>> => Ok(undefined));

// What was sent to the page by input: the mouse, the keys and text.
function input(): Array<[string, Record<string, unknown>]> {
	return sent.filter(([method]) => method.startsWith('Input.'));
}

// The input as words: the mouse moving or pressed where, a key going down or up with what it types
// and the modifiers held, text put in.
function said(): string[] {
	return input().map(([method, params]) => {
		if (method === 'Input.insertText') {
			return `text ${String(params.text)}`;
		}
		if (method === 'Input.dispatchMouseEvent') {
			return `${String(params.type)} ${String(params.x)},${String(params.y)}`;
		}
		const held = params.modifiers === 0 ? '' : ` +${String(params.modifiers)}`;
		return `${String(params.type)} ${String(params.key)}${held}`;
	});
}

// The keys pressed, the mouse left out.
function keys(): string[] {
	return said().filter((line) => !line.startsWith('mouse'));
}

// What the keys typed.
function typed(): string {
	return input()
		.flatMap(([method, params]) => (method === 'Input.insertText' || params.type === 'keyDown' ? [String(params.text)] : []))
		.join('');
}

function message(result: Result<string, ApiError>): string {
	const error = result.unwrapErr();
	return 'message' in error && error.message !== undefined ? error.message : error.kind;
}

beforeEach(() => {
	mock.clearAllMocks();
	random.mockReturnValue(0.5);
	tabs += 1;
	aimedAt = 0;
	selectedAll = false;
	starts = 'none';
	pressMs = 0;
	letGo = Promise.withResolvers<void>();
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
				typed: {Small: 'S', Large: 'L'},
			},
		],
		[13, {role: 'button', name: 'Proceed to checkout', parent: 2}],
	]);
});

describe('a click', () => {
	test('scrolls the element into view, moves the mouse to it from elsewhere and clicks it, pressing as a real one does, and answers with the page after', async () => {
		expect((await act(page, {kind: 'click', ref: 10}, keep)).unwrap()).toBe('Page: read after');

		expect(sent.find(([method]) => method === 'DOM.scrollIntoViewIfNeeded')?.[1]).toEqual({backendNodeId: 10});
		// Our script, in a world of the page's own that its scripts can't see.
		expect(sent.find(([method]) => method === 'Page.createIsolatedWorld')?.[1]).toEqual({frameId: 'main', worldName: 'act'});
		expect(sent.filter(([method]) => method === 'DOM.resolveNode').every(([, params]) => params.executionContextId === 7)).toBe(true);
		// Hit-tested where the page is, scrolled; clicked where the window shows it.
		expect(sent.find(([method]) => method === 'DOM.getNodeForLocation')?.[1]).toMatchObject({x: 60, y: 130});
		const moves = input().filter(([, params]) => params.type === 'mouseMoved');
		expect(moves.length).toBeGreaterThanOrEqual(5);
		expect(moves[0]?.[1]).not.toEqual({type: 'mouseMoved', x: 60, y: 30});
		expect(moves.every(([, params]) => Number.isInteger(params.x) && Number.isInteger(params.y))).toBe(true);
		expect(input().slice(-3)).toEqual([
			['Input.dispatchMouseEvent', {type: 'mouseMoved', x: 60, y: 30}],
			['Input.dispatchMouseEvent', {type: 'mousePressed', x: 60, y: 30, button: 'left', clickCount: 1, buttons: 1, force: 0.5}],
			['Input.dispatchMouseEvent', {type: 'mouseReleased', x: 60, y: 30, button: 'left', clickCount: 1, buttons: 0}],
		]);
		expect(readPage).toHaveBeenCalledWith(page, 1);
	});

	test('lands somewhere in the element, not always its middle, and moves on from where it was let go', async () => {
		random.mockReturnValue(0.2);
		await act(page, {kind: 'click', ref: 10}, keep);
		const pressed = input().find(([, params]) => params.type === 'mousePressed')?.[1];
		expect(pressed).toMatchObject({x: 48, y: 28});

		sent.length = 0;
		random.mockReturnValue(0.5);
		await act(page, {kind: 'click', ref: 13}, keep);
		const moves = input().filter(([, params]) => params.type === 'mouseMoved');
		// From (48, 28), where the first was let go, down to ref 13's row, 150 pixels below.
		expect(moves[0]?.[1].y).toBeLessThan(40);
		expect(moves.at(-1)?.[1]).toEqual({type: 'mouseMoved', x: 60, y: 180});
	});

	test('that opens a page waits for its document, then for it to settle; one that opens a tab, for the tab’s', async () => {
		starts = 'navigation';
		expect((await act(page, {kind: 'click', ref: 13}, keep)).isOk()).toBe(true);
		expect(waited).toContain('page domcontentloaded');
		expect(waited.at(-1)).toBe('page networkidle');

		waited.length = 0;
		starts = 'tab';
		expect((await act(page, {kind: 'click', ref: 13}, keep)).isOk()).toBe(true);
		expect(waited.slice(-2)).toEqual(['tab domcontentloaded', 'tab networkidle']);
		expect(readPage).toHaveBeenLastCalledWith(newTab, 1);
		expect(keep.mock.calls).toEqual([[newTab as never]]);
	});

	test('answers with the tab it opened where the click itself took most of the moment it is watched for', async () => {
		starts = 'late tab';
		pressMs = 900;
		expect((await act(page, {kind: 'click', ref: 13}, keep)).isOk()).toBe(true);
		expect(readPage).toHaveBeenLastCalledWith(newTab, 1);
		expect(keep.mock.calls).toEqual([[newTab as never]]);
	});

	test('records the tab it opened as the task’s before reading it, and reads nothing where it can’t be', async () => {
		starts = 'tab';
		keep.mockResolvedValueOnce(Err(ApiErr.conflict('No.')));
		expect((await act(page, {kind: 'click', ref: 13}, keep)).unwrapErr()).toMatchObject({kind: 'conflict'});
		expect(readPage).not.toHaveBeenCalled();
	});

	test('on what is no longer in the page, or not in its own frame, says to read it again, and clicks nothing', async () => {
		elements.set(14, {role: 'link', name: 'Old', connected: false});
		elements.set(15, {role: 'button', name: 'In a frame', topFrame: false});
		for (const ref of [99, 14, 15]) {
			const result = await act(page, {kind: 'click', ref}, keep);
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

		expect(message(await act(page, {kind: 'click', ref: 14}, keep))).toStartWith('[ref=14] is in the page but not shown');
		expect(message(await act(page, {kind: 'click', ref: 15}, keep))).toStartWith('[ref=15] is disabled');
		expect(input()).toEqual([]);
	});

	test('on what something else is over says what covers it, and one that would land in a frame says so, clicking nothing', async () => {
		elements.set(20, {role: 'dialog', name: 'We use cookies', parent: 1});
		elements.set(21, {role: 'generic', name: '', parent: 20});
		elements.set(10, {...elements.get(10)!, landsOn: 21, where: 'covered'});
		expect(message(await act(page, {kind: 'click', ref: 10}, keep))).toBe(
			'[ref=10] is covered where it would be clicked by dialog “We use cookies” [ref=20]: a dialog, banner or menu may be open over it. Deal with that first, then read the page again with browser_read.',
		);

		elements.set(10, {...elements.get(10)!, landsOn: undefined, where: 'frame'});
		expect(message(await act(page, {kind: 'click', ref: 10}, keep))).toBe('A click on [ref=10] would land in an embedded frame, which is neither read nor clicked in here.');
		expect(input()).toEqual([]);
	});

	test('on what something the mouse opened on its way covers once it is there says so, and presses nothing', async () => {
		elements.set(10, {...elements.get(10)!, coveredOnHover: true});
		expect(message(await act(page, {kind: 'click', ref: 10}, keep))).toStartWith('[ref=10] is covered where it would be clicked');
		expect(input().length).toBeGreaterThan(0);
		expect(input().some(([, params]) => params.type === 'mousePressed' || params.type === 'mouseReleased')).toBe(false);
		expect(readPage).not.toHaveBeenCalled();
	});
});

describe('typing', () => {
	test('clicks into the field and types key by key, and answers with the page after', async () => {
		expect((await act(page, {kind: 'type', ref: 11, text: 'blue socks', submit: false}, keep)).unwrap()).toBe('Page: read after');

		// Ref 11's row, from (10, 70).
		expect(said().filter((line) => line.startsWith('mousePressed'))).toEqual(['mousePressed 60,80']);
		expect(typed()).toBe('blue socks');
		expect(keys().slice(0, 4)).toEqual(['keyDown b', 'keyUp b', 'keyDown l', 'keyUp l']);
		expect(sent.some(([method]) => method === 'DOM.focus')).toBe(false);
	});

	test('holds Shift for a capital or a symbol of a shifted key', async () => {
		await act(page, {kind: 'type', ref: 11, text: 'Da@', submit: false}, keep);
		expect(keys()).toEqual(['rawKeyDown Shift +8', 'keyDown D +8', 'keyUp D +8', 'keyUp Shift', 'keyDown a', 'keyUp a', 'rawKeyDown Shift +8', 'keyDown @ +8', 'keyUp @ +8', 'keyUp Shift']);
		expect(input().find(([, params]) => params.key === '@')?.[1]).toMatchObject({code: 'Digit2', windowsVirtualKeyCode: 50, text: '@'});
	});

	test('puts in what no key types as text, and long text at once, as pasted', async () => {
		await act(page, {kind: 'type', ref: 11, text: 'café ☕', submit: false}, keep);
		expect(keys().filter((line) => !line.startsWith('keyUp'))).toEqual(['keyDown c', 'keyDown a', 'keyDown f', 'text é', 'keyDown  ', 'text ☕']);
		expect(typed()).toBe('café ☕');

		sent.length = 0;
		const long = 'word '.repeat(30);
		await act(page, {kind: 'type', ref: 11, text: long, submit: false}, keep);
		expect(keys()).toEqual([`text ${long}`]);
	});

	test('empties a field that holds something with Ctrl+A and Backspace first; where the page keeps Ctrl+A, selects it by our script', async () => {
		elements.set(11, {...elements.get(11)!, filled: true});
		await act(page, {kind: 'type', ref: 11, text: 'ok', submit: false}, keep);
		expect(keys()).toEqual(['rawKeyDown Control +2', 'rawKeyDown a +2', 'keyUp a +2', 'keyUp Control', 'rawKeyDown Backspace', 'keyUp Backspace', 'keyDown o', 'keyUp o', 'keyDown k', 'keyUp k']);

		sent.length = 0;
		elements.set(11, {...elements.get(11)!, filled: true, keepsCtrlA: true});
		await act(page, {kind: 'type', ref: 11, text: '', submit: false}, keep);
		const steps = sent.flatMap(([method, params]) =>
			method === 'Runtime.callFunctionOn' ? [/^function (\w+)/.exec(String(params.functionDeclaration))?.[1]] : params.type === 'rawKeyDown' ? [`${String(params.key)}`] : [],
		);
		expect(steps.slice(steps.indexOf('Control'))).toEqual(['Control', 'a', 'Backspace', 'field', 'selectContent', 'Backspace']);
		expect(elements.get(11)?.filled).toBe(false);
	});

	test('gives the field the focus where the click didn’t', async () => {
		elements.set(11, {...elements.get(11)!, unfocusable: true});
		await act(page, {kind: 'type', ref: 11, text: 'x', submit: false}, keep);
		expect(sent.find(([method]) => method === 'DOM.focus')?.[1]).toEqual({backendNodeId: 11});
		expect(typed()).toBe('x');
	});

	test('gives a field something else is over the focus as a script would, rather than clicking what covers it', async () => {
		elements.set(11, {...elements.get(11)!, where: 'covered'});
		expect((await act(page, {kind: 'type', ref: 11, text: 'x', submit: false}, keep)).isOk()).toBe(true);
		expect(said().some((line) => line.startsWith('mouse'))).toBe(false);
		expect(sent.find(([method]) => method === 'DOM.focus')?.[1]).toEqual({backendNodeId: 11});
		expect(typed()).toBe('x');

		sent.length = 0;
		elements.set(11, {...elements.get(11)!, where: undefined, coveredOnHover: true});
		expect((await act(page, {kind: 'type', ref: 11, text: 'y', submit: false}, keep)).isOk()).toBe(true);
		expect(said().some((line) => line.startsWith('mousePressed'))).toBe(false);
		expect(sent.find(([method]) => method === 'DOM.focus')?.[1]).toEqual({backendNodeId: 11});
		expect(typed()).toBe('y');
	});

	test('in a field that is a part of an editor, as a paragraph of it, empties only that part', async () => {
		elements.set(11, {...elements.get(11)!, filled: true, part: true});
		await act(page, {kind: 'type', ref: 11, text: 'ok', submit: false}, keep);
		expect(keys()).toEqual(['rawKeyDown Backspace', 'keyUp Backspace', 'keyDown o', 'keyUp o', 'keyDown k', 'keyUp k']);
		expect(sent.some(([, params]) => String(params.functionDeclaration).startsWith('function selectContent'))).toBe(true);
		expect(elements.get(11)?.filled).toBe(false);
	});

	test('with submit presses Enter after, as a person’s key', async () => {
		await act(page, {kind: 'type', ref: 11, text: 'blue socks', submit: true}, keep);
		expect(input().slice(-2)).toEqual([
			['Input.dispatchKeyEvent', {type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r', unmodifiedText: '\r'}],
			['Input.dispatchKeyEvent', {type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0}],
		]);
	});

	test('into what isn’t a field, is read-only, disabled or gone, says so, and types nothing', async () => {
		elements.set(14, {role: 'textbox', name: 'Order number', field: true, readOnly: true});
		elements.set(15, {role: 'textbox', name: 'Promo code', field: true, disabled: true});

		expect(message(await act(page, {kind: 'type', ref: 13, text: 'x', submit: false}, keep))).toStartWith('[ref=13] is not a field that takes text');
		expect(message(await act(page, {kind: 'type', ref: 14, text: 'x', submit: false}, keep))).toBe('[ref=14] is read-only: the page doesn’t let it be typed into.');
		expect(message(await act(page, {kind: 'type', ref: 15, text: 'x', submit: false}, keep))).toStartWith('[ref=15] is disabled');
		expect(message(await act(page, {kind: 'type', ref: 99, text: 'x', submit: false}, keep))).toStartWith('[ref=99] is not in the page any more');
		expect(input()).toEqual([]);
	});
});

describe('choosing an option', () => {
	test('gives the list the focus and goes to the option with the arrow keys, by the list or an option of it, and answers with the page after', async () => {
		expect((await act(page, {kind: 'select', ref: 12, option: 'Large'}, keep)).unwrap()).toBe('Page: read after');
		expect(sent.find(([method]) => method === 'DOM.focus')?.[1]).toEqual({objectId: 'obj-12'});
		expect(keys()).toEqual(['rawKeyDown ArrowDown', 'keyUp ArrowDown']);
		expect(said().some((line) => line.startsWith('mouse'))).toBe(false);

		sent.length = 0;
		elements.set(16, {role: 'option', name: 'Small', parent: 12});
		expect((await act(page, {kind: 'select', ref: 16, option: 's'}, keep)).isOk()).toBe(true);
		expect(keys()).toEqual(['rawKeyDown ArrowUp', 'keyUp ArrowUp']);
		expect(sent.some(([, params]) => String(params.functionDeclaration).startsWith('function choose'))).toBe(false);
	});

	test('types the start of the option where that takes fewer keys than the arrows, as a person does', async () => {
		const options = Array.from({length: 40}, (_, index) => ({label: `Item ${index}`, value: String(index)}));
		elements.set(12, {...elements.get(12)!, options, typed: {'Item 30': 'Item 30'}});
		await act(page, {kind: 'select', ref: 12, option: 'Item 30'}, keep);
		expect(typed()).toBe('Item 30');
		expect(keys().some((line) => line.includes('Arrow'))).toBe(false);

		sent.length = 0;
		elements.set(12, {...elements.get(12)!, selected: 0, typed: {'Item 3': 'Item 3'}});
		await act(page, {kind: 'select', ref: 12, option: 'Item 3'}, keep);
		expect(keys()).toEqual(Array.from({length: 3}, () => ['rawKeyDown ArrowDown', 'keyUp ArrowDown']).flat());
	});

	test('in a list that acts on every choice, stops where the page went elsewhere on the way, and says so', async () => {
		const options = Array.from({length: 5}, (_, index) => ({label: `Page ${index + 1}`, value: String(index)}));
		elements.set(12, {...elements.get(12)!, options, typed: {}, goesOnEveryChoice: true});
		expect(message(await act(page, {kind: 'select', ref: 12, option: 'Page 4'}, keep))).toBe(
			'[ref=12] acts on every change of its choice: the page went somewhere else on the way to “Page 4”, before it was chosen. Read the page with browser_read to see where it is.',
		);
		expect(keys()).toEqual(['rawKeyDown ArrowDown', 'keyUp ArrowDown']);
		expect(heard.size).toBe(0);

		sent.length = 0;
		expect((await act(page, {kind: 'select', ref: 12, option: 'Page 2'}, keep)).unwrap()).toBe('Page: read after');
		expect(keys()).toEqual(['rawKeyDown ArrowDown', 'keyUp ArrowDown']);
		expect(sent.some(([, params]) => /^function (chosenAt|choose)\b/.test(String(params.functionDeclaration)))).toBe(false);
	});

	test('does nothing where the option is chosen already', async () => {
		expect((await act(page, {kind: 'select', ref: 12, option: 'Small'}, keep)).unwrap()).toBe('Page: read after');
		expect(input()).toEqual([]);
	});

	test('chooses it by our script where the keys didn’t, and in a list showing its options in the page', async () => {
		elements.set(12, {...elements.get(12)!, keysFail: true});
		await act(page, {kind: 'select', ref: 12, option: 'Large'}, keep);
		const chosen = () => sent.filter(([method, params]) => method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).startsWith('function choose'));
		expect(chosen().map(([, params]) => params.arguments)).toEqual([[{value: 'Large'}]]);

		sent.length = 0;
		elements.set(12, {...elements.get(12)!, keysFail: false, multiple: true});
		await act(page, {kind: 'select', ref: 12, option: 'Large'}, keep);
		expect(input()).toEqual([]);
		expect(chosen().length).toBe(1);
	});

	test('of an option it hasn’t, or one disabled, or in what is no list, says so', async () => {
		expect(message(await act(page, {kind: 'select', ref: 12, option: 'Medium'}, keep))).toBe('[ref=12] has no option “Medium”: its options are “Small”, “Large”, “Sold out”.');
		expect(message(await act(page, {kind: 'select', ref: 12, option: 'Sold out'}, keep))).toBe('The option “Sold out” of [ref=12] is disabled: the page doesn’t let it be chosen.');
		expect(message(await act(page, {kind: 'select', ref: 13, option: 'Large'}, keep))).toStartWith('[ref=13] is not a list of options: for a menu the site draws itself, browser_click it');
		expect(readPage).not.toHaveBeenCalled();
	});
});

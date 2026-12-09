import {setTimeout as sleep} from 'node:timers/promises';

import type {CDPSession, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';

import {ARROW_DOWN, ARROW_UP, around, BACKSPACE, CONTROL, CONTROL_HELD, ENTER, type Key, keyOf, mousePath, nearby, pause, type Point, SELECT_ALL, SHIFT, SHIFT_HELD, type Size} from './human';
import type {AxNode} from './outline';
import {NAVIGATION_MS, readPage, SETTLE_MS} from './page';

/**
 * An agent acting on the page it read, on an element by its ref (outline.ts), over CDP in the page's
 * own frame only, as a person would (human.ts): the mouse moved to somewhere in the element and
 * clicked, a field clicked into, emptied with Ctrl+A and Backspace and typed into key by key, a
 * list's option chosen with its keys. What is asked of the element first runs in a world of the
 * page's own that its scripts can't see, so a page watching what calls its functions sees no script
 * of ours. The answer is the page after, the new tab's where the step opened one.
 */

/** What an agent does on the page: a click, typing (pressing Enter after with `submit`), a choice. */
export type Step = {kind: 'click'; ref: number} | {kind: 'type'; ref: number; text: string; submit: boolean} | {kind: 'select'; ref: number; option: string};

// How long a step is watched for opening a page once it is done, also the moment a page is given
// to react to it. Counted from the end of the step, not its start: over a browser far off, a click
// alone takes a few round trips, and Playwright hears of the tab it opened a few more after.
const REACT_MS = 1_000;

// Up to how many characters are typed key by key; more go in at once, as a person pastes long text.
const TYPED_AT_MOST = 120;

// Up to how many options away from the one chosen an option is gone to with the arrow keys; one
// farther is typed the start of, as a person does in a long list.
const ARROWED_AT_MOST = 20;

// The name of the world our script runs in, which the page never sees.
const WORLD = 'act';

// Our own script, run on an element in our world: each a function of its own, named, `this` the element.

// What the element is, for acting on it.
const DESCRIBE = `function describe() {
	if (this.nodeType !== 1) {
		return {kind: 'none'};
	}
	const tag = this.localName;
	const textInput = tag === 'input' && ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(this.type);
	return {
		kind: 'element',
		connected: this.isConnected,
		topFrame: this.ownerDocument === document,
		disabled: this.matches(':disabled') || this.closest('[aria-disabled="true"]') !== null,
		field: textInput || tag === 'textarea' || this.isContentEditable,
		readOnly: this.readOnly === true,
	};
}`;

const describedSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('none')}),
	z.object({kind: z.literal('element'), connected: z.boolean(), topFrame: z.boolean(), disabled: z.boolean(), field: z.boolean(), readOnly: z.boolean()}),
]);

type Described = Extract<z.infer<typeof describedSchema>, {kind: 'element'}>;

// Where a click at the element lands, the element under it being `hit`: on it or in it, on what
// holds it, on a label of it, in another frame, or on something else over it.
const WHERE_HIT = `function whereHit(hit) {
	if (hit.ownerDocument !== this.ownerDocument || hit.localName === 'iframe' || hit.localName === 'frame') {
		return 'frame';
	}
	for (let node = hit; node; node = node.parentNode ?? node.host) {
		if (node === this) {
			return 'on';
		}
	}
	for (let node = this; node; node = node.parentNode ?? node.host) {
		if (node === hit) {
			return 'on';
		}
	}
	return hit.closest('label')?.control === this ? 'on' : 'covered';
}`;

const whereHitSchema = z.enum(['on', 'frame', 'covered']);

// Whether the field has the focus, itself or in it, and holds anything.
const FIELD = `function field() {
	const active = this.getRootNode().activeElement;
	return {focused: active === this || this.contains(active), filled: this.isContentEditable ? this.textContent !== '' : this.value !== ''};
}`;

const fieldSchema = z.object({focused: z.boolean(), filled: z.boolean()});

// Selects what a field holds, so what is typed next replaces it.
const SELECT_CONTENT = `function selectContent() {
	if (!this.isContentEditable) {
		this.select();
		return;
	}
	const range = document.createRange();
	range.selectNodeContents(this);
	const selection = window.getSelection();
	selection.removeAllRanges();
	selection.addRange(range);
}`;

// The list the element is, or the one the option is in.
const LIST_OF = `function listOf() {
	return this.localName === 'option' ? this.closest('select') : this;
}`;

// How the list's option, by its label or value, is gone to from the one chosen: with the arrow keys,
// `steps` of them past the options the keyboard skips, down where more than none; by our script
// alone in a list showing its options in the page (`multiple` or a `size`), where no key chooses
// one without changing others; or not at all, where it is chosen already.
const PLAN = `function plan(wanted) {
	const list = this;
	if (!list || list.localName !== 'select') {
		return {kind: 'notList'};
	}
	if (list.matches(':disabled')) {
		return {kind: 'disabled'};
	}
	if (!list.checkVisibility()) {
		return {kind: 'hidden'};
	}
	const said = (text) => text.replace(/\\s+/g, ' ').trim();
	const options = [...list.options];
	const option = options.find((found) => said(found.label) === said(wanted)) ?? options.find((found) => found.value === wanted) ?? options.find((found) => said(found.label).toLowerCase() === said(wanted).toLowerCase());
	if (!option) {
		return {kind: 'missing', options: options.map((found) => said(found.label)).slice(0, 50)};
	}
	const label = said(option.label);
	if (option.disabled || option.closest('optgroup')?.disabled) {
		return {kind: 'optionDisabled', label};
	}
	if (list.multiple || list.size > 1) {
		return {kind: 'byScript', label};
	}
	const index = options.indexOf(option);
	const from = list.selectedIndex;
	if (from === index) {
		return {kind: 'chosen', label};
	}
	const passed = index > from ? options.slice(from + 1, index + 1) : options.slice(index, from);
	const steps = passed.filter((found) => !found.disabled && !found.hidden && !found.closest('optgroup')?.disabled).length;
	return {kind: 'keys', label, index, steps: index > from ? steps : -steps};
}`;

const planSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('notList')}),
	z.object({kind: z.literal('disabled')}),
	z.object({kind: z.literal('hidden')}),
	z.object({kind: z.literal('missing'), options: z.array(z.string())}),
	z.object({kind: z.literal('optionDisabled'), label: z.string()}),
	z.object({kind: z.literal('byScript'), label: z.string()}),
	z.object({kind: z.literal('chosen'), label: z.string()}),
	z.object({kind: z.literal('keys'), label: z.string(), index: z.number(), steps: z.number()}),
]);

type Plan = z.infer<typeof planSchema>;

// Whether the list's option at `index` is the one chosen.
const CHOSEN_AT = `function chosenAt(index) {
	return this.selectedIndex === index;
}`;

// Chooses the list's option by its label or value, as a script does: selected, then the list's
// input and change events, which the page can tell no person made. Only where keys can't.
const CHOOSE = `function choose(wanted) {
	const said = (text) => text.replace(/\\s+/g, ' ').trim();
	const options = [...this.options];
	const option = options.find((found) => said(found.label) === said(wanted)) ?? options.find((found) => found.value === wanted) ?? options.find((found) => said(found.label).toLowerCase() === said(wanted).toLowerCase());
	this.scrollIntoView({block: 'center'});
	this.focus();
	option.selected = true;
	this.dispatchEvent(new Event('input', {bubbles: true}));
	this.dispatchEvent(new Event('change', {bubbles: true}));
}`;

function gone(ref: number): ApiError {
	return ApiErr.validationError(
		`[ref=${ref}] is not in the page any more: the page changed since it was answered with, or the ref is of an older answer. Read the page again with browser_read and use a ref of that answer.`,
	);
}

function hidden(ref: number): ApiError {
	return ApiErr.validationError(
		`[ref=${ref}] is in the page but not shown, so it can’t be used: it may be in a menu or a tab that is closed. Read the page again with browser_read, and open what it is in first.`,
	);
}

function disabled(ref: number): ApiError {
	return ApiErr.validationError(`[ref=${ref}] is disabled: the page doesn’t let it be used yet, which may need something else filled in or chosen first.`);
}

function stopped(cause: unknown): ApiError {
	return ApiErr.providerUnreachable(cause, 'The browser stopped answering in the middle of it. Read the page with browser_read to see where it is.');
}

// What the browser answered, or `error`, where it failed: the element gone, or not shown.
async function sent<T>(sending: () => Promise<T>, error?: ApiError): Promise<Result<T, ApiError>> {
	const answer = await Result.wrapAsync(sending);
	return answer.mapErr((cause) => error ?? stopped(cause));
}

// That the browser took the command, whatever it answered.
async function done(sending: () => Promise<unknown>): Promise<Result<void, ApiError>> {
	const answer = await sent(sending);
	return answer.map(() => undefined);
}

// What our script made of the element `objectId` is, read against `schema`.
function run<T>(cdp: CDPSession, objectId: string, functionDeclaration: string, schema: z.ZodType<T>, args: Array<{objectId: string} | {value: string | number}> = []): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const {result, exceptionDetails} = $(await sent(() => cdp.send('Runtime.callFunctionOn', {objectId, functionDeclaration, arguments: args, returnByValue: true})));
		if (exceptionDetails !== undefined) {
			return $(Err(stopped(new Error(exceptionDetails.exception?.description ?? exceptionDetails.text))));
		}
		const read = schema.safeParse(result.value);
		if (!read.success) {
			return $(Err(stopped(read.error)));
		}
		return read.data;
	});
}

/** The tab a step works in: CDP on its page, our world in the page's own frame, and the tab's id. */
type Tab = {cdp: CDPSession; world: number; targetId: string};

function tabOf(cdp: CDPSession): Promise<Result<Tab, ApiError>> {
	return Do(async ($) => {
		const {frameTree} = $(await sent(() => cdp.send('Page.getFrameTree')));
		const {executionContextId} = $(await sent(() => cdp.send('Page.createIsolatedWorld', {frameId: frameTree.frame.id, worldName: WORLD})));
		const {targetInfo} = $(await sent(() => cdp.send('Target.getTargetInfo')));
		return {cdp, world: executionContextId, targetId: targetInfo.targetId};
	});
}

// Where the mouse was last let go in each tab, by its id, as this instance of the api knows, the
// latest last; a tab's first click, or one after another instance's, starts from near the element.
const mouseAt = new Map<string, Point>();
const MICE_KEPT = 1_000;

function leaveMouse(targetId: string, at: Point): void {
	mouseAt.delete(targetId);
	mouseAt.set(targetId, at);
	const oldest = mouseAt.keys().next().value;
	if (mouseAt.size > MICE_KEPT && oldest !== undefined) {
		mouseAt.delete(oldest);
	}
}

/** An element of the page as a step works on it: our script's handle on it, and what it is. */
type Element = {objectId: string; described: Described};

// The element of the ref, in the page's own frame and in the page; gone otherwise.
function elementOf(tab: Tab, ref: number): Promise<Result<Element, ApiError>> {
	return Do(async ($) => {
		const {object} = $(await sent(() => tab.cdp.send('DOM.resolveNode', {backendNodeId: ref, executionContextId: tab.world}), gone(ref)));
		const objectId = $(requirePresent(object.objectId, gone(ref)));
		const described = $(await run(tab.cdp, objectId, DESCRIBE, describedSchema));
		if (described.kind === 'none' || !described.connected || !described.topFrame) {
			return $(Err(gone(ref)));
		}
		return {objectId, described};
	});
}

/** A point of the page as the window shows it, the window's size, and how far the page is scrolled, which hit-testing counts from its top. */
type Spot = Point & {window: Size; scrolled: {x: number; y: number}};

// Somewhere in the element's first box of any size, nearer its middle than its edges, scrolled into
// view, within the window where the box runs past it; hidden where it has no box.
function spotIn(cdp: CDPSession, ref: number): Promise<Result<Spot, ApiError>> {
	return Do(async ($) => {
		$(await sent(() => cdp.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: ref}), hidden(ref)));
		const {quads} = $(await sent(() => cdp.send('DOM.getContentQuads', {backendNodeId: ref}), hidden(ref)));
		const {cssLayoutViewport} = $(await sent(() => cdp.send('Page.getLayoutMetrics')));
		const {clientWidth, clientHeight} = cssLayoutViewport;
		const boxes = quads.map((quad) => {
			const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
			const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
			return {left: Math.max(Math.min(...xs), 0), right: Math.min(Math.max(...xs), clientWidth), top: Math.max(Math.min(...ys), 0), bottom: Math.min(Math.max(...ys), clientHeight)};
		});
		const box = boxes.find((found) => found.right - found.left >= 1 && found.bottom - found.top >= 1);
		if (box === undefined) {
			return $(Err(hidden(ref)));
		}
		// Whole pixels, as a mouse gives them and hit-testing takes them, kept in the box.
		const inBox = (from: number, to: number) => Math.min(Math.max(Math.round(from + around(0.3, 0.7) * (to - from)), Math.ceil(from)), Math.ceil(to) - 1);
		return {
			x: inBox(box.left, box.right),
			y: inBox(box.top, box.bottom),
			window: {width: clientWidth, height: clientHeight},
			scrolled: {x: cssLayoutViewport.pageX, y: cssLayoutViewport.pageY},
		};
	});
}

// What is over the element where it would be clicked, as the outline would write it: its role and
// name, of it or of the nearest thing it is in that has one.
function coveredBy(nodes: AxNode[], backendNodeId: number): string {
	const byId = new Map(nodes.map((node) => [node.nodeId, node]));
	for (let node = nodes.find((found) => found.backendDOMNodeId === backendNodeId); node !== undefined; node = node.parentId === undefined ? undefined : byId.get(node.parentId)) {
		const name = String(node.name?.value ?? '').trim();
		if (!node.ignored && name !== '') {
			return ` by ${String(node.role?.value ?? 'something')} “${name.replace(/\s+/g, ' ').slice(0, 100)}”${node.backendDOMNodeId === undefined ? '' : ` [ref=${node.backendDOMNodeId}]`}`;
		}
	}
	return '';
}

// The element a click at the point lands on: the node hit-testing finds there, or, for what CSS
// draws before or after an element, the element.
const LANDED_ON = `function landedOn() {
	return this.element ?? this;
}`;

function landedOn(tab: Tab, at: Spot): Promise<Result<{objectId: string; backendNodeId: number}, ApiError>> {
	return Do(async ($) => {
		$(await sent(() => tab.cdp.send('DOM.getDocument', {depth: 0})));
		const location = {x: Math.floor(at.x + at.scrolled.x), y: Math.floor(at.y + at.scrolled.y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false};
		const {backendNodeId} = $(await sent(() => tab.cdp.send('DOM.getNodeForLocation', location)));
		const {object} = $(await sent(() => tab.cdp.send('DOM.resolveNode', {backendNodeId, executionContextId: tab.world})));
		const hit = $(requirePresent(object.objectId, stopped(null)));
		const {result} = $(await sent(() => tab.cdp.send('Runtime.callFunctionOn', {objectId: hit, functionDeclaration: LANDED_ON, returnByValue: false})));
		const objectId = $(requirePresent(result.objectId, stopped(null)));
		const {node} = $(await sent(() => tab.cdp.send('DOM.describeNode', {objectId})));
		return {objectId, backendNodeId: node.backendNodeId};
	});
}

// Where the element is clicked: somewhere in it (`spotIn`), unless a click there would land on
// something else over it, or in another frame.
function aim(tab: Tab, ref: number, objectId: string): Promise<Result<Spot, ApiError>> {
	return Do(async ($) => {
		const at = $(await spotIn(tab.cdp, ref));
		const landed = $(await landedOn(tab, at));
		const {nodes} = $(await sent(() => tab.cdp.send('Accessibility.getPartialAXTree', {backendNodeId: landed.backendNodeId, fetchRelatives: true})));
		// What another frame's document holds can't be handed to our script.
		const where = await run(tab.cdp, objectId, WHERE_HIT, whereHitSchema, [{objectId: landed.objectId}]);
		if (where.isErr() || where.value === 'frame') {
			return $(Err(ApiErr.validationError(`A click on [ref=${ref}] would land in an embedded frame, which is neither read nor clicked in here.`)));
		}
		if (where.value === 'covered') {
			return $(
				Err(
					ApiErr.validationError(
						`[ref=${ref}] is covered where it would be clicked${coveredBy(nodes, landed.backendNodeId)}: a dialog, banner or menu may be open over it. Deal with that first, then read the page again with browser_read.`,
					),
				),
			);
		}
		return at;
	});
}

// What a step started: a page in its tab, a new tab, or neither.
type Started = {kind: 'navigation'} | {kind: 'tab'; page: Page} | {kind: 'none'};

/**
 * Does `press` on the page and waits for what it started first, a page in its tab or a new tab, to
 * have its document and then a moment, as going somewhere does (page.ts); else only the moment it
 * was watched in. The page the step left the agent on, the new tab where it opened one.
 */
async function pressAndSettle(page: Page, press: () => Promise<Result<void, ApiError>>): Promise<Result<Page, ApiError>> {
	// Watched from before the press, and handled at once, so that neither is left failing unheard;
	// given up on a moment after the press is done (REACT_MS), or as the connection closes.
	// A new tab is this page's own, never one another task's tab opened meanwhile.
	const navigation = page.waitForEvent('request', {predicate: (request) => request.isNavigationRequest() && request.frame() === page.mainFrame(), timeout: NAVIGATION_MS});
	const popup = page.waitForEvent('popup', {timeout: NAVIGATION_MS});
	const started = Promise.any<Started>([navigation.then(() => ({kind: 'navigation'})), popup.then((tab) => ({kind: 'tab', page: tab}))]).catch((): Started => ({kind: 'none'}));
	const loaded = page.waitForEvent('domcontentloaded', {timeout: NAVIGATION_MS}).catch(() => undefined);
	const pressed = await press();
	if (pressed.isErr()) {
		return pressed;
	}
	const what = await Promise.race([started, sleep(REACT_MS, {kind: 'none'} satisfies Started)]);
	if (what.kind === 'none') {
		return Ok(page);
	}
	const opened = what.kind === 'tab' ? what.page : page;
	await (what.kind === 'tab' ? Result.wrapAsync(() => opened.waitForLoadState('domcontentloaded', {timeout: NAVIGATION_MS})) : loaded);
	await Result.wrapAsync(() => opened.waitForLoadState('networkidle', {timeout: SETTLE_MS}));
	return Ok(opened);
}

// The mouse moved to the point, or its left button pressed or let go there. A button held presses
// as hard as a real mouse's says it does; none held, not at all.
function mouse(cdp: CDPSession, type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', {x, y}: Point): Promise<Result<void, ApiError>> {
	if (type === 'mouseMoved') {
		return done(() => cdp.send('Input.dispatchMouseEvent', {type, x, y}));
	}
	const pressed = type === 'mousePressed' ? {buttons: 1, force: 0.5} : {buttons: 0};
	return done(() => cdp.send('Input.dispatchMouseEvent', {type, x, y, button: 'left', clickCount: 1, ...pressed}));
}

// A click at the point as a person's mouse makes it: moved there from where it was, a moment's
// aim, pressed, held a moment, let go. The moves go without waiting for the browser to answer each,
// so the page gets them as often as a mouse gives them, not a round trip apart.
function clickAt(tab: Tab, at: Spot): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const from = mouseAt.get(tab.targetId) ?? nearby(at, at.window);
		const moves: Array<Promise<Result<void, ApiError>>> = [];
		for (const point of mousePath(from, at, at.window)) {
			moves.push(mouse(tab.cdp, 'mouseMoved', point));
			await pause(8, 20);
		}
		$(Result.all(await Promise.all(moves)));
		leaveMouse(tab.targetId, {x: at.x, y: at.y});
		await pause(60, 180);
		$(await mouse(tab.cdp, 'mousePressed', at));
		await pause(50, 120);
		$(await mouse(tab.cdp, 'mouseReleased', at));
	});
}

// A key going down with `modifiers` held, typing what it types; with Control held, nothing.
function keyDown(cdp: CDPSession, key: Key, modifiers = 0): Promise<Result<void, ApiError>> {
	const {key: name, code, windowsVirtualKeyCode, text} = key;
	if (text === undefined || (modifiers & CONTROL_HELD) !== 0) {
		return done(() => cdp.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', key: name, code, windowsVirtualKeyCode, modifiers}));
	}
	return done(() => cdp.send('Input.dispatchKeyEvent', {type: 'keyDown', key: name, code, windowsVirtualKeyCode, modifiers, text, unmodifiedText: text}));
}

function keyUp(cdp: CDPSession, key: Key, modifiers = 0): Promise<Result<void, ApiError>> {
	const {key: name, code, windowsVirtualKeyCode} = key;
	return done(() => cdp.send('Input.dispatchKeyEvent', {type: 'keyUp', key: name, code, windowsVirtualKeyCode, modifiers}));
}

// A key pressed and held a moment, with `modifiers` held.
function press(cdp: CDPSession, key: Key, modifiers = 0): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await keyDown(cdp, key, modifiers));
		await pause(30, 90);
		$(await keyUp(cdp, key, modifiers));
	});
}

// The key of a character, pressed with Shift held where it needs it.
function pressChar(cdp: CDPSession, key: Key, shift: boolean): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		if (!shift) {
			return $(await press(cdp, key));
		}
		$(await keyDown(cdp, SHIFT, SHIFT_HELD));
		await pause(20, 60);
		$(await press(cdp, key, SHIFT_HELD));
		await pause(10, 40);
		$(await keyUp(cdp, SHIFT));
	});
}

function insert(cdp: CDPSession, text: string): Promise<Result<void, ApiError>> {
	return done(() => cdp.send('Input.insertText', {text}));
}

// Types the text into what has the focus, key by key at a typist's pace; what no key types, as an
// emoji or a line break, put in as a keyboard's input method does, and long text at once, as pasted.
function typeText(cdp: CDPSession, text: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		if (text.length > TYPED_AT_MOST) {
			return $(await insert(cdp, text));
		}
		let unkeyed = '';
		for (const char of text) {
			const keyed = keyOf(char);
			if (keyed === null) {
				unkeyed += char;
				continue;
			}
			if (unkeyed !== '') {
				$(await insert(cdp, unkeyed));
				unkeyed = '';
				await pause(40, 140);
			}
			$(await pressChar(cdp, keyed.key, keyed.shift));
			await pause(40, 140);
		}
		if (unkeyed !== '') {
			$(await insert(cdp, unkeyed));
		}
	});
}

// Empties the field that has the focus as a person does: all of it selected with Ctrl+A, then
// Backspace; where the page keeps Ctrl+A to itself, as some editors do, selected by our script.
function empty(cdp: CDPSession, objectId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await keyDown(cdp, CONTROL, CONTROL_HELD));
		await pause(40, 100);
		$(await press(cdp, SELECT_ALL, CONTROL_HELD));
		await pause(20, 60);
		$(await keyUp(cdp, CONTROL));
		await pause(80, 200);
		$(await press(cdp, BACKSPACE));
		if (!$(await run(cdp, objectId, FIELD, fieldSchema)).filled) {
			return;
		}
		$(await run(cdp, objectId, SELECT_CONTENT, z.undefined()));
		$(await press(cdp, BACKSPACE));
	});
}

// A click on the element, unless it would land on something else over it, or in another frame.
function click(tab: Tab, page: Page, ref: number): Promise<Result<Page, ApiError>> {
	return Do(async ($) => {
		const {objectId, described} = $(await elementOf(tab, ref));
		if (described.disabled) {
			return $(Err(disabled(ref)));
		}
		const at = $(await aim(tab, ref, objectId));
		return $(await pressAndSettle(page, () => clickAt(tab, at)));
	});
}

// Clicks into the field, empties it, types the text, and presses Enter after with `submit`.
function type(tab: Tab, page: Page, step: {ref: number; text: string; submit: boolean}): Promise<Result<Page, ApiError>> {
	return Do(async ($) => {
		const {ref, text, submit} = step;
		const {objectId, described} = $(await elementOf(tab, ref));
		if (!described.field) {
			return $(Err(ApiErr.validationError(`[ref=${ref}] is not a field that takes text: give the ref of a textbox, a searchbox or a text area, or browser_click it if it is a button.`)));
		}
		if (described.disabled) {
			return $(Err(disabled(ref)));
		}
		if (described.readOnly) {
			return $(Err(ApiErr.validationError(`[ref=${ref}] is read-only: the page doesn’t let it be typed into.`)));
		}
		$(await clickAt(tab, $(await aim(tab, ref, objectId))));
		await pause(150, 400);
		const field = $(await run(tab.cdp, objectId, FIELD, fieldSchema));
		// A field a click doesn't give the focus to, as one the page draws something of its own over, is given it.
		if (!field.focused) {
			$(await sent(() => tab.cdp.send('DOM.focus', {backendNodeId: ref}), hidden(ref)));
		}
		if (field.filled) {
			$(await empty(tab.cdp, objectId));
			await pause(100, 300);
		}
		$(await typeText(tab.cdp, text));
		if (!submit) {
			return $(await pressAndSettle(page, async () => Ok(undefined)));
		}
		await pause(200, 500);
		return $(await pressAndSettle(page, () => press(tab.cdp, ENTER)));
	});
}

// Why the option can't be chosen; null where it can.
function refused(plan: Plan, step: {ref: number; option: string}): ApiError | null {
	const {ref, option} = step;
	if (plan.kind === 'notList') {
		return ApiErr.validationError(`[ref=${ref}] is not a list of options: for a menu the site draws itself, browser_click it, then browser_click the option in the page that answers.`);
	}
	if (plan.kind === 'disabled') {
		return disabled(ref);
	}
	if (plan.kind === 'hidden') {
		return hidden(ref);
	}
	if (plan.kind === 'missing') {
		return ApiErr.validationError(`[ref=${ref}] has no option “${option}”: its options are ${plan.options.map((label) => `“${label}”`).join(', ')}.`);
	}
	if (plan.kind === 'optionDisabled') {
		return ApiErr.validationError(`The option “${plan.label}” of [ref=${ref}] is disabled: the page doesn’t let it be chosen.`);
	}
	return null;
}

// Goes to the option in the list that has the focus as a person does: by typing its label where it
// is far and a key types each character of it, else with the arrow keys, each choosing as it goes.
function chooseByKeys(cdp: CDPSession, label: string, steps: number): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const keys = [...label].map(keyOf).filter((keyed) => keyed !== null);
		if (Math.abs(steps) > ARROWED_AT_MOST && keys.length === [...label].length) {
			for (const {key, shift} of keys) {
				$(await pressChar(cdp, key, shift));
				await pause(40, 110);
			}
			return;
		}
		for (let step = 0; step < Math.abs(steps); step++) {
			$(await press(cdp, steps > 0 ? ARROW_DOWN : ARROW_UP));
			await pause(40, 160);
		}
	});
}

// Chooses the option of the list by its label or value, saying what is wrong where it can't: the
// list given the focus, as Tab gives it, and the option gone to with its keys, then, where that
// didn't choose it, by our script; in a list showing its options in the page, by our script alone.
// Not clicked open: in a page the tab went to, its options open in a popup keys sent over CDP never
// reach, and that stays open over the page.
function select(tab: Tab, page: Page, step: {ref: number; option: string}): Promise<Result<Page, ApiError>> {
	return Do(async ($) => {
		const {objectId} = $(await elementOf(tab, step.ref));
		const {result} = $(await sent(() => tab.cdp.send('Runtime.callFunctionOn', {objectId, functionDeclaration: LIST_OF, returnByValue: false})));
		const list = result.objectId;
		if (list === undefined) {
			return $(Err(refused({kind: 'notList'}, step) ?? stopped(null)));
		}
		const plan = $(await run(tab.cdp, list, PLAN, planSchema, [{value: step.option}]));
		const refusal = refused(plan, step);
		if (refusal !== null) {
			return $(Err(refusal));
		}
		if (plan.kind === 'chosen') {
			return page;
		}
		const byScript = () => run(tab.cdp, list, CHOOSE, z.undefined(), [{value: step.option}]);
		if (plan.kind !== 'keys') {
			return $(await pressAndSettle(page, byScript));
		}
		$(await sent(() => tab.cdp.send('DOM.scrollIntoViewIfNeeded', {objectId: list}), hidden(step.ref)));
		return $(
			await pressAndSettle(page, () =>
				Do(async ($$) => {
					$$(await sent(() => tab.cdp.send('DOM.focus', {objectId: list}), hidden(step.ref)));
					await pause(200, 500);
					$$(await chooseByKeys(tab.cdp, plan.label, plan.steps));
					// A list the choice took the tab away from can't be asked; it was chosen.
					const chosen = await run(tab.cdp, list, CHOSEN_AT, z.boolean(), [{value: plan.index}]);
					if (chosen.isErr() || chosen.value) {
						return;
					}
					$$(await byScript());
				}),
			),
		);
	});
}

/** Does the step and answers with the page after, the new tab's where it opened one, which `keep` records first as the task's. */
export async function act(page: Page, step: Step, keep: (opened: Page) => Promise<Result<void, ApiError>>): Promise<Result<string, ApiError>> {
	await Result.wrapAsync(() => page.waitForLoadState('domcontentloaded', {timeout: SETTLE_MS}));
	const cdp = await page.context().newCDPSession(page);
	const stepped = await Do<Page, ApiError>(async ($) => $(await doStep($(await tabOf(cdp)), page, step)));
	await Result.wrapAsync(() => cdp.detach());
	if (stepped.isErr()) {
		return stepped;
	}
	if (stepped.value !== page) {
		const kept = await keep(stepped.value);
		if (kept.isErr()) {
			return kept;
		}
	}
	return readPage(stepped.value, 1);
}

function doStep(tab: Tab, page: Page, step: Step): Promise<Result<Page, ApiError>> {
	if (step.kind === 'click') {
		return click(tab, page, step.ref);
	}
	if (step.kind === 'type') {
		return type(tab, page, step);
	}
	return select(tab, page, step);
}

import {setTimeout as sleep} from 'node:timers/promises';

import type {CDPSession, Page, Request} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';

import {ARROW_DOWN, ARROW_UP, around, BACKSPACE, CONTROL, CONTROL_HELD, ENTER, type Key, keyOf, mousePath, nearby, pause, type Point, SELECT_ALL, SHIFT, SHIFT_HELD, type Size} from './human';
import type {AxNode} from './outline';
import {NAVIGATION_MS, readPage, SETTLE_MS} from './page';
import {
	CHOOSE,
	chooseSchema,
	CHOSEN_AT,
	DESCRIBE,
	describedSchema,
	FIELD,
	fieldSchema,
	LANDED_ON,
	LIST_OF,
	PLAN,
	type Plan,
	planSchema,
	SELECT_CONTENT,
	WHERE_HIT,
	whereHitSchema,
} from './page-script';

/**
 * An agent acting on the page it read, on an element by its ref (outline.ts), over CDP in the page's
 * own frame only, as a person would (human.ts): the mouse moved to somewhere in the element and
 * clicked, a field clicked into, emptied with Ctrl+A and Backspace and typed into key by key, a
 * list's option chosen with its keys. What is asked of the element first runs in a world of the
 * page's own that its scripts can't see (page-script.ts), so a page watching what calls its
 * functions sees no script of ours. The answer is the page after, the new tab's where the step
 * opened one.
 */

/** What an agent does on the page: a click, typing (pressing Enter after with `submit`), a choice. */
export type Step = {kind: 'click'; ref: number} | {kind: 'type'; ref: number; text: string; submit: boolean} | {kind: 'select'; ref: number; option: string};

// How long a step is watched for opening a page once it is done, also the moment a page is given
// to react to it. Counted from the end of the step, not its start: over a browser far off, a click
// alone takes a few round trips, and Playwright hears of the tab it opened a few more after.
const REACT_MS = 1_000;

// Up to how many characters are typed key by key; more go in at once, as a person pastes long text.
const TYPED_AT_MOST = 120;

// The name of the world our script runs in, which the page never sees. The browser keeps one world
// of a name for each document, so each step finds the one the step before it made.
const WORLD = 'act';

type Described = Extract<z.infer<typeof describedSchema>, {kind: 'element'}>;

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

function notList(ref: number): ApiError {
	return ApiErr.validationError(`[ref=${ref}] is not a list of options: for a menu the site draws itself, browser_click it, then browser_click the option in the page that answers.`);
}

function missing(ref: number, option: string, options: string[]): ApiError {
	return ApiErr.validationError(`[ref=${ref}] has no option “${option}”: its options are ${options.map((label) => `“${label}”`).join(', ')}.`);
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
async function done<T>(sending: () => Promise<T>): Promise<Result<void, ApiError>> {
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

/**
 * Input for the page, sent without waiting for the browser to answer each event, so the page gets
 * them as far apart as a hand makes them, not a round trip apart, in the order they were sent;
 * `answered` waits for every answer so far.
 */
type Input = {cdp: CDPSession; sending: Array<Promise<Result<void, ApiError>>>};

// Whether the browser took all the input sent so far.
async function answered(input: Input): Promise<Result<void, ApiError>> {
	const answers = await Promise.all(input.sending.splice(0));
	return Result.all(answers).map(() => undefined);
}

// The mouse moved to the point, or its left button pressed or let go there. A button held presses
// as hard as a real mouse's says it does; none held, not at all.
function mouse(input: Input, type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', {x, y}: Point): void {
	if (type === 'mouseMoved') {
		input.sending.push(done(() => input.cdp.send('Input.dispatchMouseEvent', {type, x, y})));
		return;
	}
	const pressed = type === 'mousePressed' ? {buttons: 1, force: 0.5} : {buttons: 0};
	input.sending.push(done(() => input.cdp.send('Input.dispatchMouseEvent', {type, x, y, button: 'left', clickCount: 1, ...pressed})));
}

// A key going down with `modifiers` held, typing what it types; with Control held, nothing.
function keyDown(input: Input, key: Key, modifiers = 0): void {
	const {key: name, code, windowsVirtualKeyCode, text} = key;
	if (text === undefined || (modifiers & CONTROL_HELD) !== 0) {
		input.sending.push(done(() => input.cdp.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', key: name, code, windowsVirtualKeyCode, modifiers})));
		return;
	}
	input.sending.push(done(() => input.cdp.send('Input.dispatchKeyEvent', {type: 'keyDown', key: name, code, windowsVirtualKeyCode, modifiers, text, unmodifiedText: text})));
}

function keyUp(input: Input, key: Key, modifiers = 0): void {
	const {key: name, code, windowsVirtualKeyCode} = key;
	input.sending.push(done(() => input.cdp.send('Input.dispatchKeyEvent', {type: 'keyUp', key: name, code, windowsVirtualKeyCode, modifiers})));
}

// A key pressed and held a moment, with `modifiers` held.
async function press(input: Input, key: Key, modifiers = 0): Promise<void> {
	keyDown(input, key, modifiers);
	await pause(30, 90);
	keyUp(input, key, modifiers);
}

// The key of a character, pressed with Shift held where it needs it.
async function pressChar(input: Input, key: Key, shift: boolean): Promise<void> {
	if (!shift) {
		await press(input, key);
		return;
	}
	keyDown(input, SHIFT, SHIFT_HELD);
	await pause(20, 60);
	await press(input, key, SHIFT_HELD);
	await pause(10, 40);
	keyUp(input, SHIFT);
}

function insert(input: Input, text: string): void {
	input.sending.push(done(() => input.cdp.send('Input.insertText', {text})));
}

// Types the text into what has the focus, key by key at a typist's pace; what no key types, as an
// emoji or a line break, put in as a keyboard's input method does, and long text at once, as pasted.
async function typeText(input: Input, text: string): Promise<void> {
	if (text.length > TYPED_AT_MOST) {
		insert(input, text);
		return;
	}
	let unkeyed = '';
	for (const char of text) {
		const keyed = keyOf(char);
		if (keyed === null) {
			unkeyed += char;
			continue;
		}
		if (unkeyed !== '') {
			insert(input, unkeyed);
			unkeyed = '';
			await pause(40, 140);
		}
		await pressChar(input, keyed.key, keyed.shift);
		await pause(40, 140);
	}
	if (unkeyed !== '') {
		insert(input, unkeyed);
	}
}

/** The tab a step works in: CDP on its page, our world in the page's own frame, the tab's id, and its input. */
type Tab = {cdp: CDPSession; world: number; targetId: string; input: Input};

function tabOf(cdp: CDPSession): Promise<Result<Tab, ApiError>> {
	return Do(async ($) => {
		const {frameTree} = $(await sent(() => cdp.send('Page.getFrameTree')));
		const {executionContextId} = $(await sent(() => cdp.send('Page.createIsolatedWorld', {frameId: frameTree.frame.id, worldName: WORLD})));
		const {targetInfo} = $(await sent(() => cdp.send('Target.getTargetInfo')));
		return {cdp, world: executionContextId, targetId: targetInfo.targetId, input: {cdp, sending: []}};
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

/** Where a click at a point lands, from the element: on it, in another frame, or on something else over it, which `by` names. */
type Hit = {where: z.infer<typeof whereHitSchema>; by: string};

// Where a click at the point lands, from the element `objectId`.
function hitAt(tab: Tab, objectId: string, at: Spot): Promise<Result<Hit, ApiError>> {
	return Do(async ($) => {
		$(await sent(() => tab.cdp.send('DOM.getDocument', {depth: 0})));
		const location = {x: Math.floor(at.x + at.scrolled.x), y: Math.floor(at.y + at.scrolled.y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false};
		const {backendNodeId} = $(await sent(() => tab.cdp.send('DOM.getNodeForLocation', location)));
		const {object} = $(await sent(() => tab.cdp.send('DOM.resolveNode', {backendNodeId, executionContextId: tab.world})));
		const hit = $(requirePresent(object.objectId, stopped(null)));
		const {result} = $(await sent(() => tab.cdp.send('Runtime.callFunctionOn', {objectId: hit, functionDeclaration: LANDED_ON, returnByValue: false})));
		const landed = $(requirePresent(result.objectId, stopped(null)));
		const {node} = $(await sent(() => tab.cdp.send('DOM.describeNode', {objectId: landed})));
		// What another frame's document holds can't be handed to our script.
		const where = await run(tab.cdp, objectId, WHERE_HIT, whereHitSchema, [{objectId: landed}]);
		if (where.isErr() || where.value === 'frame') {
			return {where: 'frame', by: ''};
		}
		if (where.value === 'on') {
			return {where: 'on', by: ''};
		}
		const {nodes} = $(await sent(() => tab.cdp.send('Accessibility.getPartialAXTree', {backendNodeId: node.backendNodeId, fetchRelatives: true})));
		return {where: 'covered', by: coveredBy(nodes, node.backendNodeId)};
	});
}

// Why the element can't be clicked where the click would land; null where it can.
function refusalOf(ref: number, hit: Hit): ApiError | null {
	if (hit.where === 'frame') {
		return ApiErr.validationError(`A click on [ref=${ref}] would land in an embedded frame, which is neither read nor clicked in here.`);
	}
	if (hit.where === 'covered') {
		return ApiErr.validationError(
			`[ref=${ref}] is covered where it would be clicked${hit.by}: a dialog, banner or menu may be open over it. Deal with that first, then read the page again with browser_read.`,
		);
	}
	return null;
}

// Where the element is clicked, somewhere in it (`spotIn`), and where a click there lands.
function aim(tab: Tab, ref: number, objectId: string): Promise<Result<{at: Spot; hit: Hit}, ApiError>> {
	return Do(async ($) => {
		const at = $(await spotIn(tab.cdp, ref));
		const hit = $(await hitAt(tab, objectId, at));
		return {at, hit};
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

/**
 * A click at the point as a person's mouse makes it: moved there from where it was, then, where the
 * click still lands on the element (`objectId`) once the mouse is there, as a menu that opens on
 * hovering on the way may cover it, a moment's aim, pressed, held a moment, let go. Where it landed;
 * not pressed where that is not on the element.
 */
function clickAt(tab: Tab, at: Spot, objectId: string): Promise<Result<Hit, ApiError>> {
	return Do(async ($) => {
		const from = mouseAt.get(tab.targetId) ?? nearby(at, at.window);
		for (const point of mousePath(from, at, at.window)) {
			mouse(tab.input, 'mouseMoved', point);
			await pause(8, 20);
		}
		$(await answered(tab.input));
		leaveMouse(tab.targetId, {x: at.x, y: at.y});
		const hit = $(await hitAt(tab, objectId, at));
		if (hit.where !== 'on') {
			return hit;
		}
		await pause(60, 180);
		mouse(tab.input, 'mousePressed', at);
		await pause(50, 120);
		mouse(tab.input, 'mouseReleased', at);
		$(await answered(tab.input));
		return hit;
	});
}

// A click on the element, unless it would land on something else over it, or in another frame.
function click(tab: Tab, page: Page, ref: number): Promise<Result<Page, ApiError>> {
	return Do(async ($) => {
		const {objectId, described} = $(await elementOf(tab, ref));
		if (described.disabled) {
			return $(Err(disabled(ref)));
		}
		const {at, hit} = $(await aim(tab, ref, objectId));
		const refused = refusalOf(ref, hit);
		if (refused !== null) {
			return $(Err(refused));
		}
		return $(
			await pressAndSettle(page, async () => {
				const clicked = await clickAt(tab, at, objectId);
				if (clicked.isErr()) {
					return clicked;
				}
				const late = refusalOf(ref, clicked.value);
				return late === null ? Ok(undefined) : Err(late);
			}),
		);
	});
}

/**
 * Empties the field that has the focus as a person does: all of it selected with Ctrl+A, then
 * Backspace; where the page keeps Ctrl+A to itself, as some editors do, selected by our script.
 * A `part` of an editor, as one paragraph of it, has only itself selected, by our script, since
 * Ctrl+A would select the whole editor.
 */
function empty(tab: Tab, objectId: string, part: boolean): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		if (part) {
			$(await run(tab.cdp, objectId, SELECT_CONTENT, z.undefined()));
			await press(tab.input, BACKSPACE);
			return $(await answered(tab.input));
		}
		keyDown(tab.input, CONTROL, CONTROL_HELD);
		await pause(40, 100);
		await press(tab.input, SELECT_ALL, CONTROL_HELD);
		await pause(20, 60);
		keyUp(tab.input, CONTROL);
		await pause(80, 200);
		await press(tab.input, BACKSPACE);
		$(await answered(tab.input));
		if (!$(await run(tab.cdp, objectId, FIELD, fieldSchema)).filled) {
			return;
		}
		$(await run(tab.cdp, objectId, SELECT_CONTENT, z.undefined()));
		await press(tab.input, BACKSPACE);
		$(await answered(tab.input));
	});
}

/**
 * Clicks into the field, empties it, types the text, and presses Enter after with `submit`. A field
 * something else is over, as a label or a banner the page draws over it, is given the focus as a
 * script would rather than clicked.
 */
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
		const {at, hit} = $(await aim(tab, ref, objectId));
		if (hit.where === 'frame') {
			return $(Err(refusalOf(ref, hit) ?? stopped(null)));
		}
		const clicked = hit.where === 'on' && $(await clickAt(tab, at, objectId)).where === 'on';
		await pause(150, 400);
		const field = $(await run(tab.cdp, objectId, FIELD, fieldSchema));
		if (!clicked || !field.focused) {
			$(await sent(() => tab.cdp.send('DOM.focus', {backendNodeId: ref}), hidden(ref)));
		}
		if (field.filled) {
			$(await empty(tab, objectId, described.part));
			await pause(100, 300);
		}
		await typeText(tab.input, text);
		$(await answered(tab.input));
		if (!submit) {
			return $(await pressAndSettle(page, async () => Ok(undefined)));
		}
		await pause(200, 500);
		return $(
			await pressAndSettle(page, async () => {
				await press(tab.input, ENTER);
				return answered(tab.input);
			}),
		);
	});
}

// Why the option can't be chosen; null where it can.
function refused(plan: Plan, step: {ref: number; option: string}): ApiError | null {
	const {ref, option} = step;
	if (plan.kind === 'notList') {
		return notList(ref);
	}
	if (plan.kind === 'disabled') {
		return disabled(ref);
	}
	if (plan.kind === 'hidden') {
		return hidden(ref);
	}
	if (plan.kind === 'missing') {
		return missing(ref, option, plan.options);
	}
	if (plan.kind === 'optionDisabled') {
		return ApiErr.validationError(`The option “${plan.label}” of [ref=${ref}] is disabled: the page doesn’t let it be chosen.`);
	}
	return null;
}

/**
 * Goes to the option in the list that has the focus as a person does, each key choosing as it goes:
 * typing the start of its label where that takes fewer keys than the arrows, else with the arrow
 * keys. Stops once `left` says the page went elsewhere, as a list that acts on every choice takes
 * it; whether every key was pressed.
 */
async function chooseByKeys(input: Input, plan: {steps: number; typed: string | null}, left: () => boolean): Promise<boolean> {
	const typed = plan.typed === null ? [] : [...plan.typed].map(keyOf);
	const typeable = plan.typed !== null && typed.length < Math.abs(plan.steps) && typed.every((keyed) => keyed !== null);
	const arrow = plan.steps > 0 ? ARROW_DOWN : ARROW_UP;
	const keys = typeable ? typed.flatMap((keyed) => (keyed === null ? [] : [keyed])) : Array.from({length: Math.abs(plan.steps)}, () => ({key: arrow, shift: false}));
	for (const [index, {key, shift}] of keys.entries()) {
		if (index > 0 && left()) {
			return false;
		}
		await pressChar(input, key, shift);
		await pause(typeable ? 40 : 60, typeable ? 110 : 160);
	}
	return true;
}

/**
 * Chooses the option of the list by its label or value, saying what is wrong where it can't: the
 * list given the focus, as Tab gives it, and the option gone to with its keys, then, where that
 * didn't choose it, by our script; in a list showing its options in the page, or for an option the
 * keyboard never stops on, by our script alone. Not clicked open: in a page the tab went to, its
 * options open in a popup keys sent over CDP never reach, and that stays open over the page.
 */
function select(tab: Tab, page: Page, step: {ref: number; option: string}): Promise<Result<Page, ApiError>> {
	return Do(async ($) => {
		const {ref, option} = step;
		const {objectId} = $(await elementOf(tab, ref));
		const {result} = $(await sent(() => tab.cdp.send('Runtime.callFunctionOn', {objectId, functionDeclaration: LIST_OF, returnByValue: false})));
		const list = $(requirePresent(result.objectId, notList(ref)));
		const plan = $(await run(tab.cdp, list, PLAN, planSchema, [{value: option}]));
		const refusal = refused(plan, step);
		if (refusal !== null) {
			return $(Err(refusal));
		}
		if (plan.kind === 'chosen') {
			return page;
		}
		const byScript = () =>
			Do<void, ApiError>(async ($$) => {
				const chosen = $$(await run(tab.cdp, list, CHOOSE, chooseSchema, [{value: option}]));
				if (chosen.kind === 'missing') {
					return $$(Err(missing(ref, option, chosen.options)));
				}
			});
		if (plan.kind !== 'keys') {
			return $(await pressAndSettle(page, byScript));
		}
		$(await sent(() => tab.cdp.send('DOM.scrollIntoViewIfNeeded', {objectId: list}), hidden(ref)));
		// Whether the page went elsewhere since the first key: a list that acts on every choice.
		const away = {left: false};
		const watch = (request: Request) => {
			if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
				away.left = true;
			}
		};
		page.on('request', watch);
		const chose = await pressAndSettle(page, () =>
			Do<void, ApiError>(async ($$) => {
				$$(await sent(() => tab.cdp.send('DOM.focus', {objectId: list}), hidden(ref)));
				await pause(200, 500);
				const all = await chooseByKeys(tab.input, plan, () => away.left);
				const keys = await answered(tab.input);
				if (!all) {
					return $$(
						Err(
							ApiErr.validationError(
								`[ref=${ref}] acts on every change of its choice: the page went somewhere else on the way to “${plan.label}”, before it was chosen. Read the page with browser_read to see where it is.`,
							),
						),
					);
				}
				// A page the choice itself took the tab to can't be asked of the list: the choice was made.
				if (away.left) {
					return;
				}
				$$(keys);
				if ($$(await run(tab.cdp, list, CHOSEN_AT, z.boolean(), [{value: plan.index}]))) {
					return;
				}
				$$(await byScript());
			}),
		);
		page.off('request', watch);
		return $(chose);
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

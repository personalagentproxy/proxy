import type {BrowserContext, CDPSession, Page} from 'playwright-core';
import {Err, Ok, Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';

import type {NativeToolRefusal} from '../tool';
import type {AxNode} from './outline';
import {currentPage, isSitePage, NAVIGATION_MS, offSite, readPage, SETTLE_MS} from './page';
import {payingName, payingPress, payingRefusal, type PressPlace} from './paying';

/**
 * An agent acting on the page it read: a click, typing into a field, a choice in a list, each on an
 * element by its ref, the `backendDOMNodeId` the outline printed (outline.ts), over CDP on the
 * browser's last page, in its own frame only, as reading is. As a person would: an element is
 * scrolled into view and clicked in its middle with the mouse, a field focused, emptied and typed
 * into, a list's option chosen with the events a choice fires; nothing is added to the site's page.
 * A press that would pay is refused before anything is done (paying.ts): what a click would land on
 * is found where it would land, and it and everything it is in are checked by their names, and
 * the page by its address and headings, so a click on what holds a pay button is refused too, and
 * a bare Confirm on a checkout; an Enter, by the buttons of the field's form.
 * Off the site nothing is done. The answer is the page after, as reading answers it, once a page
 * the step opened, in the tab or a new one, has its document.
 */

/** What an agent does on the page: a click, typing (pressing Enter after with `submit`), a choice. */
export type Step = {kind: 'click'; ref: number} | {kind: 'type'; ref: number; text: string; submit: boolean} | {kind: 'select'; ref: number; option: string};

// How long a step is watched for opening a page, in its tab or a new one, which is also the moment
// a page is given to react to it where it opens none.
const REACT_MS = 1_000;

const STOPPED = 'The browser stopped answering in the middle of it. Read the page with browser_read to see where it is.';

// The page's own script, run on an element: each a function of its own, named, `this` the element.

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
		topFrame: window === window.top,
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

// Where a click at the element's middle lands, the element under it being `hit`: on it or in it, on
// what holds it, on a label of it, in another frame, or on something else over it.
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

// The buttons of the field's form that submit it, which an Enter in the field may press.
const SUBMIT_BUTTONS = `function submitButtons() {
	const form = this.form ?? this.closest('form');
	if (!form) {
		return [];
	}
	return [...form.elements].filter((control) => (control.localName === 'button' && control.type === 'submit') || (control.localName === 'input' && ['submit', 'image'].includes(control.type)));
}`;

// Chooses the option of the list, the element or the list an option of it is in, by its label, or
// its value, as a person's choice does: selected, then the list's input and change events.
const CHOOSE = `function choose(wanted) {
	const list = this.localName === 'option' ? this.closest('select') : this;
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
	if (option.disabled) {
		return {kind: 'optionDisabled', label: said(option.label)};
	}
	list.scrollIntoView({block: 'center'});
	list.focus();
	option.selected = true;
	list.dispatchEvent(new Event('input', {bubbles: true}));
	list.dispatchEvent(new Event('change', {bubbles: true}));
	return {kind: 'chosen', label: said(option.label)};
}`;

const chosenSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('notList')}),
	z.object({kind: z.literal('disabled')}),
	z.object({kind: z.literal('hidden')}),
	z.object({kind: z.literal('missing'), options: z.array(z.string())}),
	z.object({kind: z.literal('optionDisabled'), label: z.string()}),
	z.object({kind: z.literal('chosen'), label: z.string()}),
]);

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

// What a step that went wrong in the browser's middle is answered with.
function stopped(cause: unknown): ApiError {
	return ApiErr.providerUnreachable(cause, STOPPED);
}

// What the browser answered, or `error`, where it failed: the element gone, or not shown.
async function sent<T>(sending: () => Promise<T>, error?: ApiError): Promise<Result<T, ApiError>> {
	const answer = await Result.wrapAsync(sending);
	return answer.mapErr((cause) => error ?? stopped(cause));
}

// What the page's own script made of the element `objectId` is, read against `schema`.
function run<T>(cdp: CDPSession, objectId: string, functionDeclaration: string, schema: z.ZodType<T>, args: Array<{objectId: string} | {value: string}> = []): Promise<Result<T, ApiError>> {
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

/** An element of the page as a step works on it: the page's own script's handle on it, and what it is. */
type Element = {objectId: string; described: Described};

// The element of the ref, in the page's own frame and in the page; gone otherwise.
function elementOf(cdp: CDPSession, ref: number): Promise<Result<Element, ApiError>> {
	return Do(async ($) => {
		const {object} = $(await sent(() => cdp.send('DOM.resolveNode', {backendNodeId: ref}), gone(ref)));
		if (object.objectId === undefined) {
			return $(Err(gone(ref)));
		}
		const {objectId} = object;
		const described = $(await run(cdp, objectId, DESCRIBE, describedSchema));
		if (described.kind === 'none' || !described.connected || !described.topFrame) {
			return $(Err(gone(ref)));
		}
		return {objectId, described};
	});
}

/** A point of the page as the window shows it, and how far the page is scrolled, which hit-testing counts from its top. */
type Spot = {x: number; y: number; scrolled: {x: number; y: number}};

// The middle of the element's first box of any size, scrolled into view, kept within the window
// where the box runs past it; hidden where it has no box.
function middleOf(cdp: CDPSession, ref: number): Promise<Result<Spot, ApiError>> {
	return Do(async ($) => {
		$(await sent(() => cdp.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: ref}), hidden(ref)));
		const {quads} = $(await sent(() => cdp.send('DOM.getContentQuads', {backendNodeId: ref}), hidden(ref)));
		const {cssLayoutViewport} = $(await sent(() => cdp.send('Page.getLayoutMetrics')));
		const boxes = quads.map((quad) => {
			const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
			const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
			return {
				left: Math.max(Math.min(...xs), 0),
				right: Math.min(Math.max(...xs), cssLayoutViewport.clientWidth),
				top: Math.max(Math.min(...ys), 0),
				bottom: Math.min(Math.max(...ys), cssLayoutViewport.clientHeight),
			};
		});
		const box = boxes.find((found) => found.right - found.left >= 1 && found.bottom - found.top >= 1);
		if (box === undefined) {
			return $(Err(hidden(ref)));
		}
		// Whole pixels, which hit-testing takes.
		return {x: Math.floor((box.left + box.right) / 2), y: Math.floor((box.top + box.bottom) / 2), scrolled: {x: cssLayoutViewport.pageX, y: cssLayoutViewport.pageY}};
	});
}

// The accessibility tree's line of the element and what it is in.
function namesAround(cdp: CDPSession, backendNodeId: number): Promise<Result<AxNode[], ApiError>> {
	return Do(async ($) => {
		const {nodes} = $(await sent(() => cdp.send('Accessibility.getPartialAXTree', {backendNodeId, fetchRelatives: true})));
		return nodes;
	});
}

// The names of the page's headings, which say what the page is for (Payment, Review your order),
// for telling a page about paying; none where the browser can't say, the address still telling.
async function headingsOf(cdp: CDPSession): Promise<string[]> {
	const headings = await Result.wrapAsync(async () => {
		const {root} = await cdp.send('DOM.getDocument', {depth: 0});
		const {nodes} = await cdp.send('Accessibility.queryAXTree', {nodeId: root.nodeId, role: 'heading'});
		return nodes.map((node) => String(node.name?.value ?? ''));
	});
	return headings.unwrapOr([]);
}

// Where a press on the page is, for telling whether the page is about paying: its address and headings.
async function placeOf(cdp: CDPSession, page: Page): Promise<PressPlace> {
	return {url: page.url(), names: await headingsOf(cdp)};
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

function landedOn(cdp: CDPSession, at: Spot): Promise<Result<{objectId: string; backendNodeId: number}, ApiError>> {
	return Do(async ($) => {
		$(await sent(() => cdp.send('DOM.getDocument', {depth: 0})));
		const location = {x: Math.floor(at.x + at.scrolled.x), y: Math.floor(at.y + at.scrolled.y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false};
		const {backendNodeId} = $(await sent(() => cdp.send('DOM.getNodeForLocation', location)));
		const {object} = $(await sent(() => cdp.send('DOM.resolveNode', {backendNodeId})));
		const hit = $(requirePresent(object.objectId, stopped(null)));
		const {result} = $(await sent(() => cdp.send('Runtime.callFunctionOn', {objectId: hit, functionDeclaration: LANDED_ON, returnByValue: false})));
		const objectId = $(requirePresent(result.objectId, stopped(null)));
		const {node} = $(await sent(() => cdp.send('DOM.describeNode', {objectId})));
		return {objectId, backendNodeId: node.backendNodeId};
	});
}

// What a step started: a page in its tab, a new tab, or neither.
type Started = {kind: 'navigation'} | {kind: 'tab'; page: Page} | {kind: 'none'};

// Whichever the page started first in the moment it is watched: a page in its tab, or a new tab.
function firstStarted(navigation: Promise<unknown>, tab: Promise<Page>): Promise<Started> {
	return new Promise((resolve) => {
		let missed = 0;
		const miss = () => {
			missed += 1;
			if (missed === 2) {
				resolve({kind: 'none'});
			}
		};
		navigation.then(() => resolve({kind: 'navigation'}), miss);
		tab.then((page) => resolve({kind: 'tab', page}), miss);
	});
}

/**
 * Does `press` on the page and waits for what it started: a page it opened in its tab, or in a new
 * one, to have its document and then a moment, as going somewhere does (page.ts); else only the
 * moment it was watched in.
 */
async function pressAndSettle<T>(context: BrowserContext, page: Page, press: () => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	// Watched from before the press, and handled at once, so that neither is left failing unheard.
	const navigation = page.waitForEvent('request', {predicate: (request) => request.isNavigationRequest() && request.frame() === page.mainFrame(), timeout: REACT_MS});
	const started = firstStarted(navigation, context.waitForEvent('page', {timeout: REACT_MS}));
	const loaded = page.waitForEvent('domcontentloaded', {timeout: NAVIGATION_MS}).then(
		() => undefined,
		() => undefined,
	);
	const pressed = await press();
	if (pressed.isErr()) {
		return pressed;
	}
	const what = await started;
	if (what.kind === 'none') {
		return pressed;
	}
	const opened = what.kind === 'tab' ? what.page : page;
	if (what.kind === 'tab') {
		await Result.wrapAsync(() => opened.waitForLoadState('domcontentloaded', {timeout: NAVIGATION_MS}));
	}
	if (what.kind === 'navigation') {
		await loaded;
	}
	await Result.wrapAsync(() => opened.waitForLoadState('networkidle', {timeout: SETTLE_MS}));
	return pressed;
}

// A click in the middle of the element as a person's mouse makes it: moved there, pressed, let go.
function clickAt(cdp: CDPSession, {x, y}: Spot): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await sent(() => cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y})));
		$(await sent(() => cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1})));
		$(await sent(() => cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1})));
	});
}

function pressKey(cdp: CDPSession, key: {key: string; code: string; windowsVirtualKeyCode: number; text?: string}): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		$(await sent(() => cdp.send('Input.dispatchKeyEvent', {type: key.text === undefined ? 'rawKeyDown' : 'keyDown', ...key, unmodifiedText: key.text})));
		$(await sent(() => cdp.send('Input.dispatchKeyEvent', {type: 'keyUp', key: key.key, code: key.code, windowsVirtualKeyCode: key.windowsVirtualKeyCode})));
	});
}

const ENTER = {key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r'};
const BACKSPACE = {key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8};

// A click on the element, unless it would land on something else over it, in another frame, or on
// something that pays.
function click(cdp: CDPSession, context: BrowserContext, page: Page, site: string, ref: number): Promise<Result<void, ApiError | NativeToolRefusal>> {
	return Do(async ($) => {
		const {objectId, described} = $(await elementOf(cdp, ref));
		if (described.disabled) {
			return $(Err(disabled(ref)));
		}
		const at = $(await middleOf(cdp, ref));
		const landed = $(await landedOn(cdp, at));
		const nodes = $(await namesAround(cdp, landed.backendNodeId));
		const paying = payingPress(nodes, landed.backendNodeId, await placeOf(cdp, page));
		if (paying !== null) {
			return $(Err({kind: 'refused' as const, message: `Nothing was pressed: ${payingRefusal(site, paying)}`}));
		}
		// What another frame's document holds can't be handed to the page's own script.
		const where = await run(cdp, objectId, WHERE_HIT, whereHitSchema, [{objectId: landed.objectId}]);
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
		$(await pressAndSettle(context, page, () => clickAt(cdp, at)));
	});
}

// The names of the buttons of the field's form that an Enter in it may press.
function submitNames(cdp: CDPSession, objectId: string): Promise<Result<string[], ApiError>> {
	return Do(async ($) => {
		const {result} = $(await sent(() => cdp.send('Runtime.callFunctionOn', {objectId, functionDeclaration: SUBMIT_BUTTONS, returnByValue: false})));
		if (result.objectId === undefined) {
			return [];
		}
		const listed = result.objectId;
		const {result: items} = $(await sent(() => cdp.send('Runtime.getProperties', {objectId: listed, ownProperties: true})));
		const buttons = items.filter((item) => /^\d+$/.test(item.name)).flatMap((item) => (item.value?.objectId === undefined ? [] : [item.value.objectId]));
		const names: string[] = [];
		for (const button of buttons) {
			const {nodes} = $(await sent(() => cdp.send('Accessibility.getPartialAXTree', {objectId: button, fetchRelatives: false})));
			names.push(...nodes.map((node) => String(node.name?.value ?? '')));
		}
		return names;
	});
}

// Where an Enter in the field is: the page's address and headings, and the names of what the field is in.
function fieldPlace(cdp: CDPSession, page: Page, ref: number): Promise<Result<PressPlace, ApiError>> {
	return Do(async ($) => {
		const around = $(await namesAround(cdp, ref));
		const {url, names} = await placeOf(cdp, page);
		return {url, names: [...names, ...around.map((node) => String(node.name?.value ?? ''))]};
	});
}

// Types into the field, replacing what it holds, and presses Enter after with `submit`, unless an
// Enter there may press a button of its form that pays.
function type(cdp: CDPSession, context: BrowserContext, page: Page, site: string, step: {ref: number; text: string; submit: boolean}): Promise<Result<void, ApiError | NativeToolRefusal>> {
	return Do(async ($) => {
		const {ref, text, submit} = step;
		const {objectId, described} = $(await elementOf(cdp, ref));
		if (!described.field) {
			return $(Err(ApiErr.validationError(`[ref=${ref}] is not a field that takes text: give the ref of a textbox, a searchbox or a text area, or browser_click it if it is a button.`)));
		}
		if (described.disabled) {
			return $(Err(disabled(ref)));
		}
		if (described.readOnly) {
			return $(Err(ApiErr.validationError(`[ref=${ref}] is read-only: the page doesn’t let it be typed into.`)));
		}
		const paying = submit ? payingName($(await submitNames(cdp, objectId)), $(await fieldPlace(cdp, page, ref))) : null;
		if (paying !== null) {
			return $(
				Err({
					kind: 'refused' as const,
					message: `Nothing was typed: an Enter in [ref=${ref}] may press a button of its form, and ${payingRefusal(site, paying)} Typing into it without submit is fine.`,
				}),
			);
		}
		$(await middleOf(cdp, ref));
		$(await sent(() => cdp.send('DOM.focus', {backendNodeId: ref}), hidden(ref)));
		$(await run(cdp, objectId, SELECT_CONTENT, z.undefined()));
		// What the field held, selected, goes with what is typed over it, or with a Backspace for nothing.
		$(text === '' ? await pressKey(cdp, BACKSPACE) : (await sent(() => cdp.send('Input.insertText', {text}))).map(() => undefined));
		$(await pressAndSettle(context, page, async () => (submit ? await pressKey(cdp, ENTER) : Ok(undefined))));
	});
}

// Why the option couldn't be chosen, where it wasn't; none where it was.
function notChosen(answer: z.infer<typeof chosenSchema>, step: {ref: number; option: string}): ApiError | null {
	const {ref, option} = step;
	if (answer.kind === 'notList') {
		return ApiErr.validationError(`[ref=${ref}] is not a list of options: for a menu the site draws itself, browser_click it, then browser_click the option in the page that answers.`);
	}
	if (answer.kind === 'disabled') {
		return disabled(ref);
	}
	if (answer.kind === 'hidden') {
		return hidden(ref);
	}
	if (answer.kind === 'missing') {
		return ApiErr.validationError(`[ref=${ref}] has no option “${option}”: its options are ${answer.options.map((label) => `“${label}”`).join(', ')}.`);
	}
	if (answer.kind === 'optionDisabled') {
		return ApiErr.validationError(`The option “${answer.label}” of [ref=${ref}] is disabled: the page doesn’t let it be chosen.`);
	}
	return null;
}

// Chooses the option of the list by its label or value, saying what is wrong where it can't.
function select(cdp: CDPSession, context: BrowserContext, page: Page, step: {ref: number; option: string}): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {objectId} = $(await elementOf(cdp, step.ref));
		const choose = async () => {
			const answer = await run(cdp, objectId, CHOOSE, chosenSchema, [{value: step.option}]);
			const wrong = answer.isOk() ? notChosen(answer.value, step) : null;
			return wrong === null ? answer.map(() => undefined) : Err(wrong);
		};
		$(await pressAndSettle(context, page, choose));
	});
}

/**
 * Does the step on the browser's page and answers with the page after (page.ts readPage): an error
 * an agent can act on where it can't be done, nothing done where the page is off the site, and a
 * refusal, nothing done, where it would pay.
 */
export async function act(context: BrowserContext, site: string, step: Step): Promise<Result<string, ApiError | NativeToolRefusal>> {
	const page = await currentPage(context);
	await Result.wrapAsync(() => page.waitForLoadState('domcontentloaded', {timeout: SETTLE_MS}));
	if (!isSitePage(site, page.url())) {
		return Err(ApiErr.validationError(`Nothing was done. ${offSite(site, page.url())}`));
	}
	const cdp = await context.newCDPSession(page);
	const done = await doStep(cdp, context, page, site, step);
	await Result.wrapAsync(() => cdp.detach());
	if (done.isErr()) {
		return done;
	}
	return readPage(context, site, 1);
}

function doStep(cdp: CDPSession, context: BrowserContext, page: Page, site: string, step: Step): Promise<Result<void, ApiError | NativeToolRefusal>> {
	if (step.kind === 'click') {
		return click(cdp, context, page, site, step.ref);
	}
	if (step.kind === 'type') {
		return type(cdp, context, page, site, step);
	}
	return select(cdp, context, page, step);
}

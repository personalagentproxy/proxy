import {z} from 'zod';

/**
 * Our own script, run on an element of the page in a world of the page's own its scripts can't see
 * (act.ts): each a function of its own, named, `this` the element, written as the browser takes it.
 */

/** What the element is, for acting on it: `part` where it is part of an editor larger than it, as a paragraph of one. */
export const DESCRIBE = `function describe() {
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
		part: this.isContentEditable && this.parentElement !== null && this.parentElement.isContentEditable,
		readOnly: this.readOnly === true,
	};
}`;

export const describedSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('none')}),
	z.object({kind: z.literal('element'), connected: z.boolean(), topFrame: z.boolean(), disabled: z.boolean(), field: z.boolean(), part: z.boolean(), readOnly: z.boolean()}),
]);

/**
 * Where a click at the element lands, the element under it being `hit`: on it or in it, on what
 * holds it, on a label of it, in another frame, or on something else over it.
 */
export const WHERE_HIT = `function whereHit(hit) {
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

export const whereHitSchema = z.enum(['on', 'frame', 'covered']);

/** The element a click at a point lands on: the node hit-testing finds there, or, for what CSS draws before or after an element, the element. */
export const LANDED_ON = `function landedOn() {
	return this.element ?? this;
}`;

/** Whether the field has the focus, itself or in it, and holds anything. */
export const FIELD = `function field() {
	const active = this.getRootNode().activeElement;
	return {focused: active === this || this.contains(active), filled: this.isContentEditable ? this.textContent !== '' : this.value !== ''};
}`;

export const fieldSchema = z.object({focused: z.boolean(), filled: z.boolean()});

/** Selects what a field holds, so what is typed next replaces it. */
export const SELECT_CONTENT = `function selectContent() {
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

/** The list the element is, or the one the option is in. */
export const LIST_OF = `function listOf() {
	return this.localName === 'option' ? this.closest('select') : this;
}`;

/**
 * How the list's option, by its label or value, is gone to from the one chosen: with the keys
 * (`keys`), `steps` arrow presses past the options the keyboard skips, down where more than none,
 * or `typed`, the start of its label the list's type-ahead lands on it by, where one does, worked
 * out as Chrome's does (a first letter, or the same letter again, going on from the option chosen;
 * more letters, the first option from it on starting with them; never a disabled one); by our
 * script alone (`byScript`) in a list showing its options in the page (`multiple` or a `size`),
 * where no key chooses one without changing others, or for an option the keyboard never stops on;
 * or not at all, where it is chosen already.
 */
export const PLAN = `function plan(wanted) {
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
	const groupOf = (found) => found.closest('optgroup');
	const usable = (found) => !found.disabled && !groupOf(found)?.disabled;
	if (!usable(option)) {
		return {kind: 'optionDisabled', label};
	}
	const shown = (found) => {
		const group = groupOf(found);
		return usable(found) && !found.hidden && getComputedStyle(found).display !== 'none' && (!group || (!group.hidden && getComputedStyle(group).display !== 'none'));
	};
	if (list.multiple || list.size > 1 || !shown(option)) {
		return {kind: 'byScript', label};
	}
	const index = options.indexOf(option);
	const from = list.selectedIndex;
	if (from === index) {
		return {kind: 'chosen', label};
	}
	const passed = index > from ? options.slice(from + 1, index + 1) : options.slice(index, from);
	const steps = passed.filter(shown).length;
	const texts = options.map((found) => (usable(found) ? said(found.label).toLowerCase() : null));
	const letters = [...label];
	let at = from;
	let typed = null;
	for (let count = 1; count <= letters.length && typed === null; count++) {
		const buffer = letters.slice(0, count).join('').toLowerCase();
		const cycling = [...buffer].every((letter) => letter === buffer[0]);
		const prefix = cycling ? buffer[0] : buffer;
		const start = (at < 0 ? 0 : at) + (cycling ? 1 : 0);
		for (let offset = 0; offset < options.length; offset++) {
			const candidate = (start + offset) % options.length;
			if (texts[candidate] !== null && texts[candidate].startsWith(prefix)) {
				at = candidate;
				break;
			}
		}
		if (at === index) {
			typed = letters.slice(0, count).join('');
		}
	}
	return {kind: 'keys', label, index, steps: index > from ? steps : -steps, typed};
}`;

export const planSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('notList')}),
	z.object({kind: z.literal('disabled')}),
	z.object({kind: z.literal('hidden')}),
	z.object({kind: z.literal('missing'), options: z.array(z.string())}),
	z.object({kind: z.literal('optionDisabled'), label: z.string()}),
	z.object({kind: z.literal('byScript'), label: z.string()}),
	z.object({kind: z.literal('chosen'), label: z.string()}),
	z.object({kind: z.literal('keys'), label: z.string(), index: z.number(), steps: z.number(), typed: z.string().nullable()}),
]);

export type Plan = z.infer<typeof planSchema>;

/** Whether the list's option at `index` is the one chosen. */
export const CHOSEN_AT = `function chosenAt(index) {
	return this.selectedIndex === index;
}`;

/**
 * Chooses the list's option by its label or value, as a script does: selected, then the list's
 * input and change events, which the page can tell no person made. Only where keys can't.
 */
export const CHOOSE = `function choose(wanted) {
	const said = (text) => text.replace(/\\s+/g, ' ').trim();
	const options = [...this.options];
	const option = options.find((found) => said(found.label) === said(wanted)) ?? options.find((found) => found.value === wanted) ?? options.find((found) => said(found.label).toLowerCase() === said(wanted).toLowerCase());
	if (!option) {
		return {kind: 'missing', options: options.map((found) => said(found.label)).slice(0, 50)};
	}
	this.scrollIntoView({block: 'center'});
	this.focus();
	option.selected = true;
	this.dispatchEvent(new Event('input', {bubbles: true}));
	this.dispatchEvent(new Event('change', {bubbles: true}));
	return {kind: 'chosen'};
}`;

export const chooseSchema = z.discriminatedUnion('kind', [z.object({kind: z.literal('missing'), options: z.array(z.string())}), z.object({kind: z.literal('chosen')})]);

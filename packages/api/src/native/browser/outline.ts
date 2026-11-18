/**
 * A page as an agent reads it: its accessibility tree, as Chrome gives it over CDP
 * (`Accessibility.getFullAXTree`), written as an indented outline in the spirit of Playwright's
 * aria snapshot. Each line is a part of the page, its role, name and the states that matter, under
 * what it is in; plain text is a line of its own. What can be acted on (links, buttons, fields,
 * options, anything focusable) carries `[ref=N]`, N the node's `backendDOMNodeId`, which Chrome
 * keeps for as long as the element is in the page, so nothing has to be kept between calls to find
 * it again; a link carries its address too, since an agent that only reads goes on by opening it.
 * What is ignored or says nothing is left out: a container with no name and no role worth saying
 * is not written, its content written in its place. Pure, so it is tested on saved trees.
 */

/** A value in the tree: a name, a state, a field's value. */
export type AxValue = {type: string; value?: string | number | boolean};

/** A node of the tree, with what of it the outline reads. */
export type AxNode = {
	nodeId: string;
	ignored: boolean;
	role?: AxValue;
	name?: AxValue;
	value?: AxValue;
	properties?: Array<{name: string; value: AxValue}>;
	childIds?: string[];
	parentId?: string;
	backendDOMNodeId?: number;
};

// Written for nothing: the pieces Chrome cuts text into, a list item's bullet, a line break.
const SKIPPED = new Set(['InlineTextBox', 'ListMarker', 'LineBreak']);

// Written even with no name, for the shape they give what is in them.
const STRUCTURE = new Set([
	'list',
	'listitem',
	'table',
	'grid',
	'treegrid',
	'row',
	'cell',
	'gridcell',
	'columnheader',
	'rowheader',
	'form',
	'search',
	'navigation',
	'main',
	'banner',
	'contentinfo',
	'complementary',
	'dialog',
	'alertdialog',
	'alert',
	'menu',
	'menubar',
	'tablist',
	'tabpanel',
	'tree',
	'listbox',
	'paragraph',
	'article',
	'blockquote',
	'figure',
	'heading',
]);

// What can be acted on, focusable or not; anything else focusable is too.
const ACTIONABLE = new Set([
	'link',
	'button',
	'textbox',
	'searchbox',
	'combobox',
	'checkbox',
	'radio',
	'switch',
	'slider',
	'spinbutton',
	'option',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'tab',
	'treeitem',
	'listbox',
	'DisclosureTriangle',
]);

// Fields whose content is their value: what Chrome puts inside them repeats it.
const TEXT_FIELDS = new Set(['textbox', 'searchbox', 'spinbutton']);

const CELLS = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);

// The longest a name is written; text is written whole.
const MAX_NAME = 300;

// What a node comes to: text, or a line with what is under it. `bare` is a node written as its
// role and name alone, nothing to act on, no state, no address: a row of bare cells is one line.
type Item = {kind: 'text'; text: string} | {kind: 'node'; head: string; role: string; name: string; bare: boolean; children: Item[]};

function squash(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function textOf(value: AxValue | undefined): string {
	if (value?.value === undefined) {
		return '';
	}
	return squash(String(value.value));
}

function property(node: AxNode, name: string): string | number | boolean | undefined {
	return node.properties?.find((found) => found.name === name)?.value.value;
}

function quoted(text: string): string {
	return JSON.stringify(text.length > MAX_NAME ? `${text.slice(0, MAX_NAME)}…` : text);
}

// Where a link goes, as short as it can be said: from the page's own origin, its path.
function addressOf(url: string, pageUrl: string): string | null {
	if (!URL.canParse(url)) {
		return null;
	}
	const address = new URL(url);
	if (address.protocol !== 'https:' && address.protocol !== 'http:') {
		return null;
	}
	if (URL.canParse(pageUrl) && new URL(pageUrl).origin === address.origin) {
		return `${address.pathname}${address.search}${address.hash}`;
	}
	return address.href;
}

// The states that matter, as Playwright writes them: a heading's level, checked, disabled,
// expanded or collapsed, selected, pressed, required.
function statesOf(node: AxNode, role: string): string[] {
	const states: string[] = [];
	const level = property(node, 'level');
	if (role === 'heading' && level !== undefined) {
		states.push(`level=${level}`);
	}
	const checked = String(property(node, 'checked'));
	if (checked === 'true') {
		states.push('checked');
	}
	if (checked === 'mixed') {
		states.push('checked=mixed');
	}
	if (property(node, 'disabled') === true) {
		states.push('disabled');
	}
	const expanded = property(node, 'expanded');
	if (expanded !== undefined) {
		states.push(expanded === true ? 'expanded' : 'collapsed');
	}
	if (property(node, 'selected') === true) {
		states.push('selected');
	}
	if (String(property(node, 'pressed')) === 'true') {
		states.push('pressed');
	}
	if (property(node, 'required') === true) {
		states.push('required');
	}
	return states;
}

function isActionable(node: AxNode, role: string): boolean {
	return ACTIONABLE.has(role) || property(node, 'focusable') === true;
}

// Text beside text is one line: Chrome cuts a sentence wherever its markup changes, as around a
// word in bold. A space goes between two pieces only where both sides are letters or digits, as
// two blocks' words are, since a sentence's own spaces are in its pieces.
function joinText(items: Item[]): Item[] {
	const joined: Item[] = [];
	for (const item of items) {
		const last = joined.at(-1);
		if (item.kind === 'text' && last?.kind === 'text') {
			const between = /[\p{L}\p{N}]$/u.test(last.text) && /^[\p{L}\p{N}]/u.test(item.text) ? ' ' : '';
			joined[joined.length - 1] = {kind: 'text', text: `${last.text}${between}${item.text}`.replace(/\s+/g, ' ')};
			continue;
		}
		joined.push(item);
	}
	return joined;
}

// Text as compared with a name: without its spaces, which the two may have in different places.
function unspaced(text: string): string {
	return text.replace(/\s+/g, '');
}

type Tree = {byId: Map<string, AxNode>; pageUrl: string};

function childrenOf(tree: Tree, node: AxNode): Item[] {
	return joinText(
		(node.childIds ?? []).flatMap((id) => {
			const child = tree.byId.get(id);
			return child === undefined ? [] : itemsOf(tree, child);
		}),
	);
}

// What one node comes to, itself or, where it says nothing, what is in it.
function itemsOf(tree: Tree, node: AxNode): Item[] {
	const role = textOf(node.role);
	if (SKIPPED.has(role)) {
		return [];
	}
	if (role === 'StaticText') {
		// Kept with the spaces at its ends, which say whether it runs on into the text beside it.
		const text = node.ignored ? '' : String(node.name?.value ?? '').replace(/\s+/g, ' ');
		return text.trim() === '' ? [] : [{kind: 'text', text}];
	}
	// Only the main frame is read: a frame's own document is another tree, which isn't asked for.
	if (role === 'Iframe' && !node.ignored) {
		return [{kind: 'node', head: 'iframe (another frame, not read)', role, name: '', bare: false, children: []}];
	}
	const children = childrenOf(tree, node);
	if (node.ignored || role === 'RootWebArea') {
		return children;
	}
	const name = textOf(node.name);
	const ref = isActionable(node, role) ? node.backendDOMNodeId : undefined;
	if (name === '' && ref === undefined && !STRUCTURE.has(role)) {
		return children;
	}
	const value = textOf(node.value);
	const url = role === 'link' ? addressOf(String(property(node, 'url') ?? ''), tree.pageUrl) : null;
	const marks = [...statesOf(node, role), ...(ref === undefined ? [] : [`ref=${ref}`]), ...(url === null ? [] : [`url=${url}`]), ...(value === '' || value === name ? [] : [`value=${quoted(value)}`])];
	const head = [role, ...(name === '' ? [] : [quoted(name)]), ...marks.map((mark) => `[${mark}]`)].join(' ');
	// What only says the name or the value again is left out, as a link's text, or a field's.
	const said = (item: Item) => item.kind === 'text' && (unspaced(name).includes(unspaced(item.text)) || item.text.trim() === value);
	const kept = TEXT_FIELDS.has(role) ? [] : children.filter((item) => !said(item));
	return [{kind: 'node', head, role, name, bare: marks.length === 0, children: kept}];
}

// A plain cell's content, where it is one piece of text: its name, or the text in it.
function cellText(item: Item): string | null {
	if (item.kind !== 'node' || !CELLS.has(item.role) || !item.bare) {
		return null;
	}
	if (item.children.length === 0) {
		return item.name;
	}
	const only = item.children[0];
	return item.children.length === 1 && only?.kind === 'text' && item.name === '' ? only.text.trim() : null;
}

function write(items: Item[], depth: number, lines: string[]): void {
	const indent = '  '.repeat(depth);
	for (const item of items) {
		if (item.kind === 'text') {
			lines.push(`${indent}- text: ${item.text.trim()}`);
			continue;
		}
		// A row of plain cells is a line, its cells apart by bars, as a table of orders reads best.
		const cells = item.role === 'row' && item.children.length > 0 ? item.children.map(cellText) : [];
		if (cells.length > 0 && cells.every((cell) => cell !== null)) {
			lines.push(`${indent}- ${item.head}: ${cells.join(' | ')}`);
			continue;
		}
		const only = item.children[0];
		if (item.children.length === 1 && only?.kind === 'text') {
			lines.push(`${indent}- ${item.head}: ${only.text.trim()}`);
			continue;
		}
		lines.push(`${indent}- ${item.head}${item.children.length === 0 ? '' : ':'}`);
		write(item.children, depth + 1, lines);
	}
}

/** The page's tree as outline lines, from its root, the node with no parent; `pageUrl` is where the page is, for its links' addresses. */
export function outlineLines(nodes: AxNode[], pageUrl: string): string[] {
	const root = nodes.find((node) => node.parentId === undefined) ?? nodes[0];
	if (root === undefined) {
		return [];
	}
	const lines: string[] = [];
	write(itemsOf({byId: new Map(nodes.map((node) => [node.nodeId, node])), pageUrl}, root), 0, lines);
	return lines;
}

function piecesOf(line: string, size: number): string[] {
	const pieces: string[] = [];
	for (let start = 0; start < line.length; start += size) {
		pieces.push(line.slice(start, start + size));
	}
	return pieces;
}

/**
 * The lines in parts of at most `size` characters each, cut between lines; a line longer than a
 * part is cut where it has to be. One part, empty, for no lines.
 */
export function cutIntoParts(lines: string[], size: number): string[] {
	const parts: string[] = [];
	let current = '';
	for (const line of lines.flatMap((whole) => piecesOf(whole, size))) {
		if (current !== '' && current.length + 1 + line.length > size) {
			parts.push(current);
			current = '';
		}
		current = current === '' ? line : `${current}\n${line}`;
	}
	return [...parts, current];
}

/** What an agent is answered with of a page: its title and address, then the part of its outline asked for, saying how many there are. */
export function describePage(page: {title: string; url: string; parts: string[]; part: number}): string {
	const {title, url, parts, part} = page;
	const header = [`Page: ${title === '' ? '(no title)' : title}`, `Address: ${url}`];
	if (parts.length > 1) {
		header.push(part < parts.length ? `Part ${part} of ${parts.length}: browser_read with part ${part + 1} reads on.` : `Part ${part} of ${parts.length}, the last.`);
	}
	const outline = parts[part - 1] ?? '';
	return `${header.join('\n')}\n\n${outline === '' ? '(The page shows nothing that can be read.)' : outline}`;
}

import type {AxNode} from './outline';

/**
 * The stop before paying: an agent may prepare anything on a site, a cart, a checkout, a form, but
 * the press that pays, places an order or sends money is the person's alone, on every site. In
 * English for now, it is told two ways. By name alone, where the name says it wherever it is: Place
 * order, Buy now, Pay…. By name and place, where the name is a bare word that commits only in
 * context, Confirm, Finish, Submit, Order now…, on a page about paying: its address says checkout,
 * payment, order or cart, or what the press sits in, or a heading of the page, is named so (Payment,
 * Review your order). What leads on to paying, Add to cart, Proceed to checkout, Continue to
 * payment, Next, Apply, is neither, or an agent could prepare nothing. This is a guard by name, not
 * a guarantee: a site can pay from a press named otherwise, from an Enter in a field whose form has
 * no paying button, or from a page opened by its address. A site's own checkout pages and requests
 * are added to it later, as each is recorded.
 */

// What a name starts with that says nothing of what the press does: an icon's text, a lock, "1-Click".
const LEADING = /^(?:[^\p{L}\p{N}]+|(?:securely|safely|1-click|one-click|click to|tap to)\s+)+/u;

// The ways of paying a button can be named after alone, as an express checkout's buttons are.
const WALLETS = '(?:apple pay|google pay|g pay|gpay|shop pay|amazon pay|paypal|venmo|cash app pay|samsung pay|klarna|afterpay|affirm)';

// What the name of a press that pays starts with, once it is in lower case with its spaces
// squashed. Each says why it is here; a word is whole, so Payment methods and Purchase history are
// not paying, nor Buy it again, which Amazon's orders use to put an item in the cart again.
const PAYING: RegExp[] = [
	// Pay, Pay now, Pay $12.99, Pay with card, Pay in 4, Pay later with Klarna, Pay bills.
	/^pay\b/,
	// Place order, Place your order, Place order and pay.
	/^place (?:your |my |the |an? )?order\b/,
	// Buy, Buy now, Buy it now – $20, Buy with Shop Pay, Purchase for $4.99; not Buy gift cards, a
	// page of them, nor Purchase history.
	/^(?:buy|purchase)(?: it| this)?(?: now)?(?:$|\s*[^\p{L}\p{N}\s]| (?:with|for)\b| \d)/u,
	// Complete purchase, Complete your order, Complete checkout, Make a payment.
	/^(?:complete|finish|make) (?:your |my |the |an? )?(?:purchase|order|payment|checkout|transaction|donation)\b/,
	// Confirm order, Confirm your purchase, Confirm payment, Confirm booking.
	/^confirm (?:your |my |the )?(?:order|purchase|payment|booking|reservation|subscription|transfer|bid)\b/,
	// Submit order, Submit payment, Submit your purchase.
	/^submit (?:your |my |the )?(?:order|payment|purchase|bid)\b/,
	// Send money, Send payment, Send $20; not Send message. Transfer funds, Transfer $50.
	/^(?:send|transfer) (?:the )?(?:money|payment|funds|[$€£¥])/,
	// Donate, Donate now, Donate $10.
	/^donate\b/,
	// eBay's: Commit to buy, Place bid.
	/^(?:commit to buy|place (?:your |a )?bid)\b/,
	// An express checkout's: Check out with PayPal, Continue with Apple Pay, or the wallet's name alone.
	new RegExp(`^(?:(?:check ?out|continue|donate|subscribe) with )?${WALLETS}\\b`),
	// Proceed to pay, Continue to pay; not Continue to payment, the page where the card is chosen.
	/^(?:proceed|continue|go) to pay\b/,
	// …and pay, …& buy, as Confirm and pay, Agree and purchase, Review & place order.
	/(?:\band|&) (?:pay|buy|purchase|place (?:your |the )?order)\b/,
];

// What names a way of paying rather than a press that pays: "Buy now, pay later" links to what it is.
const NOT_PAYING: RegExp[] = [/^buy now,? pay later\b/];

// A bare word that commits whatever it is on: refused on a page about paying, where it is the last
// press of a checkout (a demo shop's "Confirm" after "Payment was successful"), and fine elsewhere,
// where Confirm, Submit and Done close forms of every kind. Only the word, with now or a price or
// an arrow after it: Confirm address, Submit review, Book a demo name what they commit. Not
// Continue, Next, Proceed, Apply, Update, Save or Back, which lead on or change what is prepared;
// nor Yes or OK, which a checkout's notices ask for too.
const COMMITTING = /^(?:confirm|finish|finalize|finalise|complete|submit|done|order|book|reserve|send|authorize|authorise|approve)(?: now)?(?:$|\s*[^\p{L}\p{N}\s])/u;

// Words of an address, or of a name, that say a page is about paying: its checkout, its payment,
// its order, its cart. A word is whole, so PayPal's or Payload's pages are not.
const PAYING_ADDRESS = new Set(['checkout', 'payment', 'payments', 'pay', 'order', 'orders', 'cart', 'basket', 'billing', 'purchase']);
const PAYING_PLACE = /\b(?:checkout|check out|payment|payments|pay|billing|purchase|order|cart|basket)\b/;

function normalized(name: string): string {
	return name.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().replace(LEADING, '');
}

/** Whether pressing what is named so pays, places an order or sends money, by its name alone. */
export function isPayingName(name: string): boolean {
	const said = normalized(name);
	if (said === '' || NOT_PAYING.some((rule) => rule.test(said))) {
		return false;
	}
	return PAYING.some((rule) => rule.test(said));
}

/** Whether a press named so commits on a page about paying, as a bare Confirm or Finish does, where its name alone says nothing of paying. */
export function isCommittingName(name: string): boolean {
	return COMMITTING.test(normalized(name));
}

/**
 * Where a press is, as far as it tells whether the page is about paying: the page's address, and
 * the names of what the press sits in and of the page's headings.
 */
export type PressPlace = {url: string; names: string[]};

/**
 * Whether the place is a page about paying: its address's host or path has a word of checkout,
 * payment, order or cart, or a name around the press or a heading of the page has one. Either is
 * enough, since a miss costs an order and a refusal only a hand-over: a checkout of steps on one
 * address says checkout on each, and one whose address says nothing has a Payment or Review your
 * order heading on its last step.
 */
export function isPayingPlace(place: PressPlace): boolean {
	const address = URL.canParse(place.url) ? new URL(place.url) : null;
	const words = address === null ? [] : `${address.hostname} ${address.pathname}`.toLowerCase().split(/[^a-z]+/);
	return words.some((word) => PAYING_ADDRESS.has(word)) || place.names.some((name) => PAYING_PLACE.test(normalized(name)));
}

/** Of the names of what may be pressed, the first that pays: by its name alone, or a committing one on a page about paying; null where none does. */
export function payingName(names: string[], place: PressPlace): string | null {
	const paying = names.find((name) => isPayingName(name) || (isCommittingName(name) && isPayingPlace(place)));
	return paying ?? null;
}

// What can be pressed, whose name says what pressing it does; a container's name, as a section's
// "Place your order", says what is in it, which may be only a Back button.
const PRESSED = new Set(['button', 'link', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'tab', 'switch']);

function textOf(value: AxNode['name']): string {
	return value?.value === undefined ? '' : String(value.value);
}

/**
 * The name of what a press at a node would press that pays: the node or what it is in, of `nodes`,
 * a partial accessibility tree with the node and its ancestors (`Accessibility.getPartialAXTree`
 * with its relatives, whose siblings and children are passed over); null where none pays. Whether
 * the page is about paying is told from `page`, its address and headings, and the names of what
 * the node is in. A node the tree has no line for is checked as every pressable node of it,
 * siblings and all, since what it is in can't be told.
 */
export function payingPress(nodes: AxNode[], backendNodeId: number, page: PressPlace): string | null {
	const byId = new Map(nodes.map((node) => [node.nodeId, node]));
	const start = nodes.find((node) => node.backendDOMNodeId === backendNodeId);
	const chain: AxNode[] = [];
	for (let node = start; node !== undefined && !chain.includes(node); node = node.parentId === undefined ? undefined : byId.get(node.parentId)) {
		chain.push(node);
	}
	const checked = start === undefined ? nodes : chain;
	const pressed = checked.filter((node) => PRESSED.has(textOf(node.role))).map((node) => textOf(node.name));
	// What the press sits in, not the press itself, whose own name ("Pay") would make its place one.
	const around = checked.filter((node) => !PRESSED.has(textOf(node.role))).map((node) => textOf(node.name));
	return payingName(pressed, {url: page.url, names: [...page.names, ...around]});
}

/** What an agent is told of a press refused for paying, by the name of what it would press: that paying is the person's, to hand the browser to. */
export function payingRefusal(site: string, name: string): string {
	const said = `“${name.replace(/\s+/g, ' ').trim()}”`;
	// A bare Confirm is refused for where it is, which the agent is told, since its name says nothing of paying.
	const pressed = isPayingName(name) ? `${said} would` : `${said}, on a page about paying, may`;
	return `${pressed} pay, place an order or send money, which only the person does, themselves, on ${site}. Stop here and hand them the browser with browser_hand_over, its reason saying what is ready for them to finish, such as what is in the cart and its total.`;
}

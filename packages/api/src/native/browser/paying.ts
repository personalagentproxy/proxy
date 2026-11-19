import type {AxNode} from './outline';

/**
 * The stop before paying: an agent may prepare anything on a site, a cart, a checkout, a form, but
 * the press that pays, places an order or sends money is the person's alone, on every site. It is
 * told by the name of what would be pressed, in English for now: Place order, Buy now, Pay…, while
 * what leads on to paying, Add to cart, Proceed to checkout, Continue to payment, is not paying, or
 * an agent could prepare nothing. This is a guard by name, not a guarantee: a site can pay from a
 * press named otherwise, from an Enter in a field whose form has no paying button, or from a page
 * opened by its address. A site's own checkout pages and requests are added to it later, as each
 * is recorded.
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

// What can be pressed, whose name says what pressing it does; a container's name, as a section's
// "Place your order", says what is in it, which may be only a Back button.
const PRESSED = new Set(['button', 'link', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'tab', 'switch']);

function textOf(value: AxNode['name']): string {
	return value?.value === undefined ? '' : String(value.value);
}

/**
 * The name of what a press at a node would press that pays: the node or what it is in, of `nodes`,
 * a partial accessibility tree with the node and its ancestors (`Accessibility.getPartialAXTree`
 * with its relatives, whose siblings and children are passed over); null where none pays. A node
 * the tree has no line for is checked as every pressable node of it, siblings and all, since what
 * it is in can't be told.
 */
export function payingPress(nodes: AxNode[], backendNodeId: number): string | null {
	const byId = new Map(nodes.map((node) => [node.nodeId, node]));
	const start = nodes.find((node) => node.backendDOMNodeId === backendNodeId);
	const chain: AxNode[] = [];
	for (let node = start; node !== undefined && !chain.includes(node); node = node.parentId === undefined ? undefined : byId.get(node.parentId)) {
		chain.push(node);
	}
	const checked = start === undefined ? nodes : chain;
	const paying = checked.find((node) => PRESSED.has(textOf(node.role)) && isPayingName(textOf(node.name)));
	return paying === undefined ? null : textOf(paying.name);
}

/** What an agent is told of a press refused for paying, by the name of what it would press: that paying is the person's, to hand the browser to. */
export function payingRefusal(site: string, name: string): string {
	return `“${name.replace(/\s+/g, ' ').trim()}” would pay, place an order or send money, which only the person does, themselves, on ${site}. Stop here and hand them the browser with browser_hand_over, its reason saying what is ready for them to finish, such as what is in the cart and its total.`;
}

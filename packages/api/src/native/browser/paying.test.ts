import {describe, expect, test} from 'bun:test';

import type {AxNode} from './outline';
import {isCommittingName, isPayingName, isPayingPlace, payingName, payingPress, payingRefusal} from './paying';

/** The stop before paying: the names that pay, the ones that lead on to paying, and what a press would press. */

describe('a name that pays', () => {
	const paying = [
		'Place order',
		'Place your order',
		'Place Order',
		'PLACE ORDER · $45.00',
		'Place order and pay',
		'Buy now',
		'Buy Now',
		'Buy it now',
		'Buy now with 1-Click',
		'Buy',
		'Buy – $4.99',
		'Buy for $4.99',
		'Buy with Shop Pay',
		'Purchase',
		'Purchase now',
		'Complete purchase',
		'Complete your order',
		'Complete checkout',
		'Make a payment',
		'Pay',
		'Pay now',
		'Pay $12.99',
		'Pay with card',
		'Pay with PayPal',
		'Pay in 4',
		'Securely pay',
		'🔒 Pay now',
		'Confirm order',
		'Confirm your purchase',
		'Confirm payment',
		'Confirm booking',
		'Confirm and pay',
		'Agree & Pay',
		'Review and place order',
		'Submit order',
		'Submit payment',
		'Send money',
		'Send payment',
		'Send $20',
		'Transfer funds',
		'Donate',
		'Donate $10',
		'Commit to buy',
		'Place bid',
		'Check out with PayPal',
		'Continue with Apple Pay',
		'PayPal',
		'G Pay',
		'Proceed to pay',
	];
	for (const name of paying) {
		test(`“${name}” pays`, () => {
			expect(isPayingName(name)).toBe(true);
		});
	}
});

describe('a name that leads on to paying, or only says something of it', () => {
	const notPaying = [
		// What an agent prepares an order with.
		'Add to cart',
		' Add to cart',
		'Add to basket',
		'Proceed to checkout',
		'Proceed To Checkout',
		'Checkout',
		'Check out',
		'Go to checkout',
		'Continue to payment',
		'Review order',
		'View cart',
		'Continue shopping',
		'Buy it again',
		'Reorder',
		// Pages, and links to them, about payments or orders.
		'Payment methods',
		'Payments',
		'Your payments',
		'Purchase history',
		'Buying options',
		'Buy gift cards',
		'Order history',
		'Track order',
		'Cancel order',
		'Return or replace items',
		'Payee',
		// A way of paying named, not a press that pays: it links to what it is.
		'Buy now, pay later',
		'Buy now, pay later with Affirm – learn more',
		// Sending that isn't money, and the rest.
		'Send message',
		'Sign in',
		'Subscribe',
		'',
	];
	for (const name of notPaying) {
		test(`“${name}” does not pay`, () => {
			expect(isPayingName(name)).toBe(false);
		});
	}
});

// A partial tree as Chrome gives it for a node with its relatives: the node, its ancestors, and
// their siblings and children.
function node(nodeId: string, role: string, name: string, parentId?: string, backendDOMNodeId?: number): AxNode {
	return {
		nodeId,
		ignored: false,
		role: {type: 'role', value: role},
		name: {type: 'computedString', value: name},
		...(parentId === undefined ? {} : {parentId}),
		...(backendDOMNodeId === undefined ? {} : {backendDOMNodeId}),
	};
}

// A page that says nothing of paying: no word of it in its address, and no headings.
const nowhere = {url: 'https://shop.example.com/', names: []};

const checkout = [
	node('1', 'RootWebArea', 'Checkout', undefined, 1),
	node('2', 'form', 'Place your order', '1', 2),
	node('3', 'button', 'Place your order', '2', 3),
	{...node('4', 'generic', '', '3', 4), ignored: true},
	node('5', 'button', 'Back to cart', '2', 5),
	node('6', 'link', 'Payment methods', '1', 6),
];

describe('what a press at a node would press', () => {
	test('is the node itself where it pays', () => {
		expect(payingPress(checkout, 3, nowhere)).toBe('Place your order');
	});

	test('is what the node is in, as the text of a pay button', () => {
		expect(payingPress(checkout, 4, nowhere)).toBe('Place your order');
	});

	test('is nothing where neither it nor what it is in pays, whatever its siblings and the form it is in are called', () => {
		expect(payingPress(checkout, 5, nowhere)).toBeNull();
		expect(payingPress(checkout, 6, nowhere)).toBeNull();
	});

	test('of a node the tree has no line for, is any pressable node of it that pays', () => {
		expect(payingPress(checkout, 99, nowhere)).toBe('Place your order');
		expect(
			payingPress(
				checkout.filter((found) => found.nodeId !== '3'),
				99,
				nowhere,
			),
		).toBeNull();
	});
});

test('a refusal says paying is the person’s, and to hand them the browser, saying what is ready', () => {
	expect(payingRefusal('shop.example.com', ' Place  order ')).toBe(
		'“Place order” would pay, place an order or send money, which only the person does, themselves, on shop.example.com. Stop here and hand them the browser with browser_hand_over, its reason saying what is ready for them to finish, such as what is in the cart and its total.',
	);
});

describe('a bare word that commits only on a page about paying', () => {
	const committing = [
		'Confirm',
		'Confirm →',
		'Confirm now',
		'Confirm · $45.00',
		'Finish',
		'Finalize',
		'Complete',
		'Submit',
		'Done',
		'Order',
		'Order now',
		'Book',
		'Book now',
		'Reserve',
		'Send',
		'Authorize',
		'Approve',
	];
	for (const name of committing) {
		test(`“${name}” commits`, () => {
			expect(isCommittingName(name)).toBe(true);
		});
	}

	// What leads on through a checkout's steps, or names what it commits, which isn't paying.
	const leadingOn = [
		'Continue',
		'Next',
		'Proceed',
		'Proceed to checkout',
		'Continue to payment',
		'Back',
		'Apply',
		'Update',
		'Save',
		'Add to cart',
		'Check payment',
		'Confirm address',
		'Submit review',
		'Book a demo',
		'Completed',
		'Yes',
		'OK',
	];
	for (const name of leadingOn) {
		test(`“${name}” doesn’t`, () => {
			expect(isCommittingName(name)).toBe(false);
		});
	}
});

describe('a page about paying', () => {
	test('is told by a word of checkout, payment, order or cart in its address’s host or path', () => {
		for (const url of [
			'https://shop.example.com/checkout',
			'https://shop.example.com/checkout/step-3?x=1',
			'https://shop.example.com/cart',
			'https://shop.example.com/basket/',
			'https://shop.example.com/order/review',
			'https://shop.example.com/payment-method',
			'https://checkout.shop.example.com/',
			'https://pay.shop.example.com/',
		]) {
			expect(isPayingPlace({url, names: []}), url).toBe(true);
		}
		for (const url of [
			'https://shop.example.com/',
			'https://shop.example.com/product/12',
			'https://shop.example.com/account/profile',
			'https://www.paypal.com/',
			'https://shop.example.com/?next=/checkout',
			'not an address',
		]) {
			expect(isPayingPlace({url, names: []}), url).toBe(false);
		}
	});

	test('or by a name around the press or a heading of the page', () => {
		for (const name of ['Payment', 'Review your order', 'Checkout', 'Order summary', 'Billing address', 'Your cart']) {
			expect(isPayingPlace({url: 'https://shop.example.com/step/3', names: ['Shop', name]}), name).toBe(true);
		}
		for (const name of ['Your account', 'Contact us', 'Write a review', 'Products', '']) {
			expect(isPayingPlace({url: 'https://shop.example.com/step/3', names: [name]}), name).toBe(false);
		}
	});
});

describe('what pays, by name or by name and place', () => {
	// A demo shop's checkout: one address, /checkout, its steps told apart by their headings, the last
	// one's "Confirm" placing the order once the payment is checked.
	const shop = 'https://practicesoftwaretesting.com/checkout';
	const cases: Array<[string, string, string[], boolean]> = [
		['Proceed to checkout', shop, ['Cart'], false],
		['Proceed to checkout', shop, ['Sign in'], false],
		['Proceed to checkout', shop, ['Billing Address'], false],
		['Check payment', shop, ['Payment'], false],
		['Confirm', shop, ['Payment'], true],
		// The same word on the same steps, told by the address alone, and by the heading alone.
		['Confirm', shop, [], true],
		['Confirm', 'https://shop.example.com/step/4', ['Payment'], true],
		// What fills in a checkout's steps stays allowed on them.
		...['Continue', 'Next', 'Proceed', 'Continue to payment', 'Back', 'Apply', 'Update', 'Add to cart'].map((name): [string, string, string[], boolean] => [name, shop, ['Payment'], false]),
		// A bare word elsewhere closes some other form.
		['Confirm', 'https://shop.example.com/account/email', ['Change your email'], false],
		['Submit', 'https://shop.example.com/contact', ['Contact us'], false],
		['Done', 'https://shop.example.com/', [], false],
		['Order now', 'https://shop.example.com/menu', ['Pizzas'], false],
		['Order now', 'https://shop.example.com/cart', ['Your cart'], true],
		['Finish', 'https://shop.example.com/step/3', ['Review your order'], true],
		// A name that pays pays anywhere.
		['Place order', 'https://shop.example.com/', [], true],
	];
	for (const [name, url, names, refused] of cases) {
		test(`“${name}” at ${new URL(url).pathname} under ${names.length === 0 ? 'no heading' : names.join(', ')} is ${refused ? 'refused' : 'allowed'}`, () => {
			expect(payingName(['Back', name], {url, names})).toBe(refused ? name : null);
		});
	}

	test('a bare Confirm in what is named for paying is refused there, whatever the address, and not where it is named otherwise', () => {
		const tree = [
			node('1', 'RootWebArea', 'Shop', undefined, 1),
			node('2', 'region', 'Payment', '1', 2),
			node('3', 'button', 'Confirm', '2', 3),
			node('4', 'region', 'Your profile', '1', 4),
			node('5', 'button', 'Confirm', '4', 5),
		];
		expect(payingPress(tree, 3, nowhere)).toBe('Confirm');
		expect(payingPress(tree, 5, nowhere)).toBeNull();
		// The press's own name doesn't make its place one: a link named Payment isn't a page about paying.
		expect(payingPress([node('1', 'RootWebArea', 'Shop', undefined, 1), node('2', 'link', 'Payment', '1', 2), node('3', 'generic', 'Done', '2', 3)], 3, nowhere)).toBeNull();
	});

	test('a refusal for a bare word says it was for where it is', () => {
		expect(payingRefusal('shop.example.com', 'Confirm')).toStartWith(
			'“Confirm”, on a page about paying, may pay, place an order or send money, which only the person does, themselves, on shop.example.com.',
		);
	});
});

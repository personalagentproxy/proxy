import {describe, expect, test} from 'bun:test';

import type {AxNode} from './outline';
import {isPayingName, payingPress, payingRefusal} from './paying';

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
		expect(payingPress(checkout, 3)).toBe('Place your order');
	});

	test('is what the node is in, as the text of a pay button', () => {
		expect(payingPress(checkout, 4)).toBe('Place your order');
	});

	test('is nothing where neither it nor what it is in pays, whatever its siblings and the form it is in are called', () => {
		expect(payingPress(checkout, 5)).toBeNull();
		expect(payingPress(checkout, 6)).toBeNull();
	});

	test('of a node the tree has no line for, is any pressable node of it that pays', () => {
		expect(payingPress(checkout, 99)).toBe('Place your order');
		expect(
			payingPress(
				checkout.filter((found) => found.nodeId !== '3'),
				99,
			),
		).toBeNull();
	});
});

test('a refusal says paying is the person’s, and to hand them the browser, saying what is ready', () => {
	expect(payingRefusal('shop.example.com', ' Place  order ')).toBe(
		'“Place order” would pay, place an order or send money, which only the person does, themselves, on shop.example.com. Stop here and hand them the browser with browser_hand_over, its reason saying what is ready for them to finish, such as what is in the cart and its total.',
	);
});

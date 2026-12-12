import {describe, expect, test} from 'bun:test';

import {createPolicy, isPublicAddress} from './policy';

const NONE: ReadonlySet<string> = new Set();

// A policy whose resolver answers from a table, and whose computer has the addresses given.
function policyWith(answers: Record<string, string[]>, own: ReadonlySet<string> = NONE) {
	return createPolicy({
		lookup: async (host) => {
			const answer = answers[host];
			if (answer === undefined) {
				throw new Error('ENOTFOUND');
			}
			return answer;
		},
		own: () => own,
	});
}

describe('isPublicAddress', () => {
	test.each(['93.184.215.14', '1.1.1.1', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1'])(
		'%s is public',
		(address) => {
			expect(isPublicAddress(address, NONE)).toBe(true);
		},
	);

	test.each([
		['this network', '0.0.0.0'],
		['private', '10.1.2.3'],
		['carrier-grade NAT, as Tailscale', '100.100.100.100'],
		['loopback', '127.0.0.1'],
		['link-local, as cloud metadata', '169.254.169.254'],
		['private', '172.16.5.4'],
		['private', '172.31.255.255'],
		['IETF protocol assignments', '192.0.0.8'],
		['documentation', '192.0.2.1'],
		['6to4 relays', '192.88.99.1'],
		['private, as a router', '192.168.1.1'],
		['benchmarking', '198.18.0.1'],
		['documentation', '198.51.100.7'],
		['documentation', '203.0.113.9'],
		['multicast', '224.0.0.251'],
		['reserved', '240.0.0.1'],
		['broadcast', '255.255.255.255'],
	])('a %s address, %s, is not', (_what, address) => {
		expect(isPublicAddress(address, NONE)).toBe(false);
	});

	test('the computer’s own address is not, though public', () => {
		expect(isPublicAddress('93.184.215.14', new Set(['93.184.215.14']))).toBe(false);
	});

	test.each(['::1', '2606:4700::1111', '::ffff:127.0.0.1', 'example.com', ''])(
		'%s is no IPv4 address, so not',
		(address) => {
			expect(isPublicAddress(address, NONE)).toBe(false);
		},
	);
});

describe('createPolicy', () => {
	test('a name that resolves only to public addresses is dialled at the first', async () => {
		const check = policyWith({'example.com': ['93.184.215.14', '93.184.215.15']});
		expect((await check('example.com', 443)).unwrap()).toBe('93.184.215.14');
		expect((await check('example.com', 80)).unwrap()).toBe('93.184.215.14');
	});

	test('a public address as the host is dialled as it is', async () => {
		expect((await policyWith({})('1.1.1.1', 443)).unwrap()).toBe('1.1.1.1');
	});

	test.each([22, 25, 8080, 3000, 5432])(
		'port %d is refused before anything is resolved',
		async (port) => {
			expect((await policyWith({})('example.com', port)).unwrapErr()).toBe('port');
		},
	);

	test('a name with any address that is not public is refused outright', async () => {
		const check = policyWith({
			'mixed.example': ['93.184.215.14', '192.168.1.1'],
			localhost: ['127.0.0.1'],
		});
		expect((await check('mixed.example', 443)).unwrapErr()).toBe('forbidden');
		expect((await check('localhost', 443)).unwrapErr()).toBe('forbidden');
	});

	test('a private address, or the computer’s own, as the host is refused', async () => {
		const check = policyWith({}, new Set(['93.184.215.14']));
		expect((await check('169.254.169.254', 80)).unwrapErr()).toBe('forbidden');
		expect((await check('93.184.215.14', 443)).unwrapErr()).toBe('forbidden');
	});

	test('a name resolving to the computer’s own address is refused', async () => {
		const check = policyWith({'me.example': ['93.184.215.14']}, new Set(['93.184.215.14']));
		expect((await check('me.example', 443)).unwrapErr()).toBe('forbidden');
	});

	test.each(['::1', '2606:4700::1111', '::ffff:93.184.215.14'])(
		'an IPv6 address as the host, %s, is refused',
		async (host) => {
			expect((await policyWith({})(host, 443)).unwrapErr()).toBe('forbidden');
		},
	);

	test('a name with no address, or one the resolver fails on, is unresolvable', async () => {
		const check = policyWith({'empty.example': []});
		expect((await check('empty.example', 443)).unwrapErr()).toBe('unresolvable');
		expect((await check('nowhere.example', 443)).unwrapErr()).toBe('unresolvable');
	});

	test('no more than sixteen names are resolved at once; the rest wait their turn', async () => {
		let running = 0;
		let most = 0;
		const waiting: Array<() => void> = [];
		const check = createPolicy({
			lookup: async () => {
				running += 1;
				most = Math.max(most, running);
				await new Promise<void>((done) => waiting.push(done));
				running -= 1;
				return ['93.184.215.14'];
			},
			own: () => NONE,
		});
		const all = Promise.all(Array.from({length: 40}, (_, n) => check(`host-${n}.example`, 443)));
		while (waiting.length > 0 || running > 0) {
			await Bun.sleep(1);
			waiting.shift()?.();
		}
		const answers = await all;
		expect(most).toBe(16);
		expect(answers.every((answer) => answer.isOk())).toBe(true);
	});
});

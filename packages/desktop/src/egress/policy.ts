import {lookup} from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';

import {Err, Ok, type Result} from 'ts-results-es';
import {EGRESS_PORTS, type ResetReason} from '@proxy/contracts/egress';

// Where a stream the relay asks for may go: the public internet, on the web's ports, and nowhere
// else. The computer browses for a cloud browser that anyone who drives it steers, an agent among
// them, so the address is checked here, on the computer, not trusted from the relay: never this
// computer, its network, the router, a VPN's or Tailscale's peers, or the cloud's metadata
// addresses. The name is resolved here too, and the address checked is the one dialled, so a DNS
// answer that changes between the check and the connection can't slip a private address through.
// IPv4 only: the private and reserved parts of IPv6, with its addresses that carry IPv4 ones inside
// them, are more than a check is worth for a browser that reaches every site over IPv4 anyway.

// Never reached through the link, by IANA's special-purpose registry: "this network", private
// networks, carrier-grade NAT (Tailscale), loopback, link-local (cloud metadata), IETF protocol
// assignments, documentation, the old 6to4 relays, benchmarking, multicast, and the reserved block
// with the broadcast address in it.
const BLOCKED: ReadonlyArray<readonly [string, number]> = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.88.99.0', 24],
	['192.168.0.0', 16],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4],
];

const blocked = new net.BlockList();
for (const [range, bits] of BLOCKED) {
	blocked.addSubnet(range, bits, 'ipv4');
}

/** The computer's own IPv4 addresses, on every interface, read as each stream is checked: they change as it moves between networks. */
export function ownAddresses(): ReadonlySet<string> {
	const own = new Set<string>();
	for (const entries of Object.values(os.networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.family === 'IPv4') {
				own.add(entry.address);
			}
		}
	}
	return own;
}

/** Whether an IPv4 address is one a stream may go to: on the public internet, and not the computer's own. */
export function isPublicAddress(address: string, own: ReadonlySet<string>): boolean {
	if (net.isIPv4(address) === false) {
		return false;
	}
	return !blocked.check(address, 'ipv4') && !own.has(address);
}

export type Lookup = (host: string) => Promise<string[]>;

// The system's resolver, as the person's browser on this computer would use, IPv4 answers only.
const systemLookup: Lookup = async (host) =>
	(await lookup(host, {all: true, family: 4})).map(({address}) => address);

// The most lookups under way at once: a page opens many streams together, and a burst from the
// relay shouldn't queue the computer's resolver behind it. Those beyond wait their turn.
const MAX_LOOKUPS = 16;

export type PolicyOptions = {
	/** How a name is resolved: the system's resolver unless a test stands in for it. */
	lookup?: Lookup;
	/** The computer's own addresses: its interfaces' unless a test stands in for them. */
	own?: () => ReadonlySet<string>;
};

/** What a stream to `host` on `port` is dialled at: the address checked, or why it isn't dialled. */
export type CheckTarget = (host: string, port: number) => Promise<Result<string, ResetReason>>;

/**
 * Checks where the relay asks a stream to go: a port of the web's, and a host that is, or resolves
 * only to, public IPv4 addresses. A name with any address that isn't public is refused outright,
 * rather than dialled at a public one beside it: a name that answers with both is up to something.
 */
export function createPolicy({
	lookup: resolve = systemLookup,
	own = ownAddresses,
}: PolicyOptions = {}): CheckTarget {
	let running = 0;
	const waiting: Array<() => void> = [];

	const limited = async (host: string): Promise<string[] | null> => {
		if (running >= MAX_LOOKUPS) {
			await new Promise<void>((turn) => waiting.push(turn));
		}
		running += 1;
		const answer = await resolve(host).catch(() => null);
		running -= 1;
		waiting.shift()?.();
		return answer;
	};

	return async (host, port) => {
		if (!EGRESS_PORTS.has(port)) {
			return Err('port');
		}
		if (net.isIPv6(host)) {
			return Err('forbidden');
		}
		const mine = own();
		if (net.isIPv4(host)) {
			return isPublicAddress(host, mine) ? Ok(host) : Err('forbidden');
		}
		const addresses = (await limited(host)) ?? [];
		const first = addresses[0];
		if (first === undefined) {
			return Err('unresolvable');
		}
		if (!addresses.every((address) => isPublicAddress(address, mine))) {
			return Err('forbidden');
		}
		return Ok(first);
	};
}

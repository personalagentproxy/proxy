/**
 * Websites as connections: a site is known by its host, lowercased and without a leading `www.`
 * (`amazon.com`), which is the connection's account, and the host's subdomains are the site's too.
 * Only a public site over https is connected, and those that move money, payment apps, banks and
 * brokers, are refused for now, with their subdomains.
 */

export const WEBSITE_INTEGRATION_ID = 'website';

// Sites that move money, refused until agents can be kept from paying on them.
const REFUSED_SITES = [
	'venmo.com',
	'paypal.com',
	'cash.app',
	'zellepay.com',
	'wise.com',
	'coinbase.com',
	'robinhood.com',
	'chase.com',
	'bankofamerica.com',
	'wellsfargo.com',
	'citi.com',
	'capitalone.com',
	'usbank.com',
	'americanexpress.com',
	'discover.com',
	'schwab.com',
	'fidelity.com',
];

// Top-level names that are a machine's or a network's own, never a public site's.
const PRIVATE_TOP_LEVEL = [
	'localhost',
	'local',
	'internal',
	'lan',
	'home',
	'corp',
	'intranet',
	'test',
	'invalid',
	'example',
	'arpa',
	'onion',
];

// A label of a hostname: letters, digits and hyphens, neither first nor last a hyphen.
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// A top-level name: letters, or an internationalized one as the URL spells it; never digits, so
// an IP address is never taken for one.
const TOP_LEVEL = /^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

// Says it has a scheme, `https://` or any other.
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * What an address the person typed is as a site: its host, the site's; a site refused for now;
 * or not a public site over https at all.
 */
export type SiteAddress =
	{kind: 'site'; host: string} | {kind: 'refused'; host: string} | {kind: 'invalid'};

/** Whether `host` is the site's own, or one of its subdomains: where an agent may take its browser. */
export function isOnSite(site: string, host: string): boolean {
	return host === site || host.endsWith(`.${site}`);
}

// A name the public internet resolves, by its shape: two labels at least, the last a top-level
// name, which neither an IP address nor a machine's own name such as localhost is.
function isPublicHostname(host: string): boolean {
	const labels = host.split('.');
	const topLevel = labels.at(-1) ?? '';
	if (host.length > 253 || labels.length < 2 || PRIVATE_TOP_LEVEL.includes(topLevel)) {
		return false;
	}
	return TOP_LEVEL.test(topLevel) && labels.every((label) => LABEL.test(label));
}

/**
 * The site an address is, as the person types it: `amazon.com`, `www.amazon.com/orders` and
 * `https://amazon.com` are all `amazon.com`. A scheme other than https, a port or a sign-in in
 * the address is no site's.
 */
export function readSiteAddress(address: string): SiteAddress {
	const trimmed = address.trim();
	const withScheme = SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`;
	if (!URL.canParse(withScheme)) {
		return {kind: 'invalid'};
	}
	const url = new URL(withScheme);
	if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
		return {kind: 'invalid'};
	}
	const host = url.hostname.replace(/\.$/, '').replace(/^www\./, '');
	if (!isPublicHostname(host)) {
		return {kind: 'invalid'};
	}
	if (REFUSED_SITES.some((site) => isOnSite(site, host))) {
		return {kind: 'refused', host};
	}
	return {kind: 'site', host};
}

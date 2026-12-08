/**
 * Whether `host` is `site`'s own, or one of its subdomains: `www.amazon.com` and
 * `smile.eu.amazon.com` are on `amazon.com`, `notamazon.com` is not. Both are hostnames as a URL
 * has them, lowercased; nothing here makes them so.
 */
export function isOnSite(site: string, host: string): boolean {
	return host === site || host.endsWith(`.${site}`);
}

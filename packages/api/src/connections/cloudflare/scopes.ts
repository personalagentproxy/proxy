import type {ActionScopes} from '../integration';

/** Cloudflare's products, as its consent page names them, each read and written with a scope of its own. */

type Product = {
	name: string;
	read?: string;
	write?: string;
	// Its writing deletes nothing, as purging the cache doesn't.
	deletes?: false;
};

const PRODUCTS: Product[] = [
	{name: 'Zone', read: 'zone.read', write: 'zone.write'},
	{name: 'Zone Settings', read: 'zone-settings.read', write: 'zone-settings.write'},
	{name: 'DNS', read: 'dns.read', write: 'dns.write'},
	{name: 'Analytics', read: 'analytics.read'},
	{name: 'Account Analytics', read: 'account-analytics.read'},
	{name: 'Cache Purge', write: 'cache.purge', deletes: false},
	{name: 'Cache Settings', read: 'cache-settings.read', write: 'cache-settings.write'},
	{name: 'SSL and Certificates', read: 'ssl-and-certificates.read', write: 'ssl-and-certificates.write'},
	{name: 'Page Rules', read: 'page-rules.read', write: 'page-rules.write'},
	{name: 'Zone WAF', read: 'zone-waf.read', write: 'zone-waf.write'},
	{name: 'Workers Scripts', read: 'workers-scripts.read', write: 'workers-scripts.write'},
	{name: 'Workers Routes', read: 'workers-routes.read', write: 'workers-routes.write'},
	{name: 'Workers Tail', read: 'workers-tail.read'},
	{name: 'Workers Observability', read: 'workers-observability.read'},
	{name: 'Workers KV Storage', read: 'workers-kv-storage.read', write: 'workers-kv-storage.write'},
	{name: 'Workers R2 Storage', read: 'workers-r2.read', write: 'workers-r2.write'},
	{name: 'D1', read: 'd1.read', write: 'd1.write'},
	{name: 'Pages', read: 'page.read', write: 'page.write'},
	{name: 'Queues', read: 'queues.read', write: 'queues.write'},
	{name: 'Hyperdrive', read: 'query-cache.read', write: 'query-cache.write'},
	{name: 'Vectorize', read: 'vectorize.read', write: 'vectorize.write'},
	{name: 'Workers AI', read: 'ai.read', write: 'ai.write'},
	{name: 'Workers CI', read: 'workers-ci.read', write: 'workers-ci.write'},
	{name: 'Workers Containers', read: 'containers.read', write: 'containers.write'},
];

/** Every scope a sign-in asks for: who signed in, their accounts and refresh tokens, then each product's. */
export const CLOUDFLARE_SCOPES = ['user:read', 'account:read', 'offline_access', ...PRODUCTS.flatMap((product) => [product.read ?? [], product.write ?? []].flat())];

// Each product with a scope, reached by it alone.
function reached(scopeOf: (product: Product) => string | undefined): Record<string, string[][]> {
	return Object.fromEntries(
		PRODUCTS.flatMap((product) => {
			const scope = scopeOf(product);
			return scope === undefined ? [] : [[product.name, [[scope]]]];
		}),
	);
}

/** Each action reaches every product by its scope; reading also the accounts, which every sign-in grants. */
export const CLOUDFLARE_ACTION_SCOPES: ActionScopes = {
	read: {Accounts: [['account:read']], ...reached((product) => product.read)},
	write: reached((product) => product.write),
	delete: reached((product) => (product.deletes === false ? undefined : product.write)),
};

import type {Result} from 'ts-results-es';
import type {z} from 'zod';

import {ApiErr, type ApiError, type FetchError, httpRequest} from '@proxy/utils';
import {browserCreatedSchema, browserDestroyedSchema, browserErrorSchema, browserReachSchema, createBrowserBodySchema} from '@proxy/contracts/browser';
import {EGRESS_OFFLINE, EGRESS_OFFLINE_MESSAGE, egressDevicesSchema, egressLinkBodySchema, egressLinkSchema} from '@proxy/contracts/egress';

import type {BrowserBackend} from './backend';

/**
 * A browser backend run as a service elsewhere, reached over the protocol
 * (`@proxy/contracts/browser`): hosted Personal Agent Proxy's own, or anyone's that speaks it.
 * What the service says went wrong comes back as the api's own kind of error; a service that
 * can't be reached, or answers with something else, is a provider out of reach, as any
 * provider is.
 */

// How long a request may take: a new browser takes a few seconds to start.
const REQUEST_MS = 30_000;

export type RemoteBrowserOptions = {
	url: string;
	token: string;
	/**
	 * Headers for every request beside the token, read as each is sent: the api gives its request
	 * id, so a request's lines on the service carry the id its lines on the api do.
	 */
	headers?: () => Record<string, string>;
};

const SERVICE_UNREACHABLE = 'The browser service could not be reached. Try again in a moment.';

// The service's error as the api's: its kind where the api has it, with what the service said.
function toApiError(error: FetchError): ApiError {
	if (error.kind !== 'http') {
		// The network error itself as the cause, so the server's log says what it was.
		return ApiErr.providerUnreachable(error.kind === 'network' ? error.cause : error, SERVICE_UNREACHABLE);
	}
	const parsed = browserErrorSchema.safeParse(error.body);
	if (!parsed.success) {
		return ApiErr.providerUnreachable(error, SERVICE_UNREACHABLE);
	}
	const {kind, message} = parsed.data.error;
	if (kind === EGRESS_OFFLINE) {
		return ApiErr.unavailable(EGRESS_OFFLINE_MESSAGE);
	}
	if (kind === 'not_found') {
		return ApiErr.notFound('browser', undefined, message);
	}
	if (kind === 'conflict') {
		return ApiErr.conflict(message ?? 'The browser is busy');
	}
	if (kind === 'validation_error' || kind === 'parse_error') {
		return ApiErr.validationError(message ?? 'The browser service refused the request');
	}
	if (kind === 'forbidden' || kind === 'unauthenticated') {
		return ApiErr.unavailable('The browser service refused this server’s token');
	}
	if (kind === 'internal_error' || kind === 'db_error') {
		return ApiErr.providerUnreachable(error, 'The browser service failed on this. Try again in a moment; if it keeps failing, the people who run it have to look.');
	}
	return ApiErr.providerUnreachable(error, message ?? SERVICE_UNREACHABLE);
}

/** A backend at `url`, every request carrying `token`. */
export function remoteBrowserBackend({url, token, headers}: RemoteBrowserOptions): BrowserBackend {
	const base = url.replace(/\/+$/, '');

	const call = async <S extends z.ZodType>(method: 'GET' | 'POST' | 'DELETE', path: string, body: object | null, schema: S): Promise<Result<z.infer<S>, ApiError>> => {
		const answer = await httpRequest(
			`${base}${path}`,
			{
				method,
				headers: {...headers?.(), authorization: `Bearer ${token}`, ...(body === null ? {} : {'content-type': 'application/json'})},
				...(body === null ? {} : {body: JSON.stringify(body)}),
			},
			{schema, timeoutMs: REQUEST_MS},
		);
		return answer.mapErr(toApiError);
	};
	const at = (ref: string): string => `/browsers/${encodeURIComponent(ref)}`;

	return {
		id: 'remote',
		create: async (browser) =>
			(await call('POST', '/browsers', createBrowserBodySchema.parse(browser), browserCreatedSchema)).map(({ref, egressDevice}) => (egressDevice === undefined ? {ref} : {ref, egressDevice})),
		reach: (ref) => call('GET', at(ref), null, browserReachSchema),
		destroy: async (ref) => (await call('DELETE', at(ref), null, browserDestroyedSchema)).map(() => undefined),
		egress: {
			link: (body) => call('POST', '/egress/link', egressLinkBodySchema.parse(body), egressLinkSchema),
			devices: (userId) => call('GET', `/egress/users/${encodeURIComponent(userId)}/devices`, null, egressDevicesSchema),
		},
	};
}

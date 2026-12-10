import {z} from 'zod';

/**
 * What an agent is told of a request to a provider that failed, so it can tell a provider asking
 * it to slow down, one failing, one too slow and one out of reach apart, and do what helps: wait
 * as long as the provider asked, try again in a moment, or tell the person. `provider` is the name
 * the message gives it, "Google" or a custom MCP server's host.
 */

// What a failed request's error says of how it failed, as `FetchError` has it; kept as an error's
// cause, so read back from there with `fetchFailureSchema`.
export type FetchFailure =
	| {kind: 'network'}
	| {kind: 'timeout'; timeoutMs: number}
	| {kind: 'http'; status: number; retryAfterMs?: number}
	| {kind: 'parse'}
	| {kind: 'schema'};

export const fetchFailureSchema: z.ZodType<FetchFailure> = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('network')}),
	z.object({kind: z.literal('timeout'), timeoutMs: z.number()}),
	z.object({kind: z.literal('http'), status: z.number(), retryAfterMs: z.number().optional()}),
	z.object({kind: z.literal('parse')}),
	z.object({kind: z.literal('schema')}),
]);

/** A wait in words, rounded up: "1 second", "45 seconds", "3 minutes", "2 hours". */
export function waitInWords(ms: number): string {
	const seconds = Math.max(1, Math.ceil(ms / 1000));
	if (seconds < 120) {
		return seconds === 1 ? '1 second' : `${seconds} seconds`;
	}
	const minutes = Math.ceil(seconds / 60);
	if (minutes < 120) {
		return `${minutes} minutes`;
	}
	return `${Math.ceil(minutes / 60)} hours`;
}

/** A provider turning requests away for coming too fast, for as long as it asked, where it said. */
export function rateLimitedMessage(provider: string, retryAfterMs?: number): string {
	const wait = retryAfterMs === undefined ? 'Wait a minute' : `Wait ${waitInWords(retryAfterMs)}`;
	return `${provider} is rate limiting requests. ${wait} before trying again, and make fewer calls to it at once.`;
}

/** What `failure` was, in words an agent can act on. */
export function providerFailureMessage(provider: string, failure: FetchFailure): string {
	if (failure.kind === 'http' && failure.status === 429) {
		return rateLimitedMessage(provider, failure.retryAfterMs);
	}
	if (failure.kind === 'http' && failure.status >= 500) {
		const again =
			failure.retryAfterMs === undefined
				? 'in a moment'
				: `in ${waitInWords(failure.retryAfterMs)}`;
		return `${provider} answered with an error (HTTP ${failure.status}). Try again ${again}.`;
	}
	if (failure.kind === 'http') {
		return `${provider} answered with an error (HTTP ${failure.status}).`;
	}
	if (failure.kind === 'timeout') {
		return `${provider} didn’t answer within ${waitInWords(failure.timeoutMs)}. Try again in a moment.`;
	}
	if (failure.kind === 'parse' || failure.kind === 'schema') {
		return `${provider} answered with something that couldn’t be read.`;
	}
	return `${provider} could not be reached; try again.`;
}

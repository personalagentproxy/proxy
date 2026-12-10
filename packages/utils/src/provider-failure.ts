import type {FetchError} from './fetch';

// A wait in words, rounded up: "1 second", "45 seconds", "3 minutes", "2 hours".
function waitInWords(ms: number): string {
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

/**
 * How a request to `provider` failed, in words an agent can act on: rate limited, for as long as
 * it asked; failing, with its status; too slow; answering what couldn't be read; or out of reach.
 */
export function providerFailureMessage(provider: string, error: FetchError): string {
	if (error.kind === 'http' && error.status === 429) {
		return rateLimitedMessage(provider, error.retryAfterMs);
	}
	if (error.kind === 'http' && error.status >= 500) {
		const again =
			error.retryAfterMs === undefined ? 'in a moment' : `in ${waitInWords(error.retryAfterMs)}`;
		return `${provider} answered with an error (HTTP ${error.status}). Try again ${again}.`;
	}
	if (error.kind === 'http') {
		return `${provider} answered with an error (HTTP ${error.status}).`;
	}
	if (error.kind === 'timeout') {
		return `${provider} didn’t answer within ${waitInWords(error.timeoutMs)}. Try again in a moment.`;
	}
	if (error.kind === 'parse' || error.kind === 'schema') {
		return `${provider} answered with something that couldn’t be read.`;
	}
	return `${provider} could not be reached; try again.`;
}

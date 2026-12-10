import {ApiErr, type ApiError} from '@proxy/utils';

/** What a Cloudflare tool failing tells the model: Cloudflare's words, or ours where only signing in again fixes it. */

const SIGN_IN_AGAIN = 'whoever connected Cloudflare can sign in to it again on the connection’s page in Personal Agent Proxy';

// "This connection was not granted a scope this endpoint accepts. Reconnect and grant one of: `workers-scripts.write` (Workers Scripts Write)."
const MISSING_SCOPE = /not granted a scope this endpoint accepts\.\s*Reconnect and grant one of: ([^\n]*)/;

// "No account selected. Pass account_id …", "account_id … is not one of this session's accounts: …".
const ACCOUNT_NOT_SELECTED = /No account selected|is not one of this session's accounts/;

// The accounts Cloudflare lists, one a line: "- 0123abcd (Example Co)".
const ACCOUNT_LINE = /^- .+$/gm;

export function cloudflareToolError(text: string): ApiError {
	const said = text.trim().replace(/^Error:\s*/, '');
	const scopes = MISSING_SCOPE.exec(said)?.[1]?.match(/`[^`]+`/g);
	if (scopes) {
		return ApiErr.validationError(
			`Cloudflare turned it down: the connection’s sign-in wasn’t granted any of ${scopes.join(', ')}, one of which this request needs. To allow it, ${SIGN_IN_AGAIN}, granting one on Cloudflare’s page. Trying again won’t help until then.`,
		);
	}
	if (ACCOUNT_NOT_SELECTED.test(said)) {
		const accounts = said.match(ACCOUNT_LINE) ?? [];
		return ApiErr.validationError(
			[
				'Cloudflare turned it down: the request names no account, or one not selected when the connection was signed in to. Give the account’s id as account, with {account_id} in the path.',
				...(accounts.length === 0 ? [] : [`The accounts selected:\n${accounts.join('\n')}`]),
				`To use another account, ${SIGN_IN_AGAIN}, selecting it on Cloudflare’s page.`,
			].join('\n\n'),
		);
	}
	return ApiErr.validationError(`Cloudflare turned it down: ${said || 'it didn’t say why'}`);
}

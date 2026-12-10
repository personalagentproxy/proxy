import {LIVE_TAB_PARAM} from '@proxy/contracts/live-view';
import type {ShouldRevalidateFunctionArgs} from 'react-router';

/** One part of a page: its id in the address, what its tab says, and a count beside that where it lists things. */
export type PageTab<T extends string> = {id: T; label: string; count?: number};

/**
 * Which of a page's parts is shown, from its address's query: the one it names (`?tab=<id>`), or
 * the first where it names none, or one the page doesn't have.
 */
export function chosenTab<T extends string>(
	tabs: Array<PageTab<T>>,
	params: URLSearchParams,
): T | null {
	const named = tabs.find((tab) => tab.id === params.get('tab'));
	return named?.id ?? tabs[0]?.id ?? null;
}

// What of a page's address only says which part of what it loaded is shown: the tab, and on a
// browser profile's page the tab of its browser open over it (`LIVE_TAB_PARAM`).
const SHOWN_PARAMS = ['tab', LIVE_TAB_PARAM];

/**
 * For the route of a page with tabs: a change of the tab alone, or of the browser's tab open over a
 * profile's page, shows another part of what the page has loaded already, so it doesn't load the
 * page again.
 */
export function shouldRevalidateTabs({
	currentUrl,
	nextUrl,
	defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs): boolean {
	if (currentUrl.pathname !== nextUrl.pathname || currentUrl.search === nextUrl.search) {
		return defaultShouldRevalidate;
	}
	const withoutShown = (url: URL) => {
		const params = new URLSearchParams(url.search);
		for (const shown of SHOWN_PARAMS) {
			params.delete(shown);
		}
		return params.toString();
	};
	if (withoutShown(currentUrl) !== withoutShown(nextUrl)) {
		return defaultShouldRevalidate;
	}
	return false;
}

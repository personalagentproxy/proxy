import {setScreen} from '@/client/me-client';

// The person's screen, kept on their account: the browsers of their browser profiles open at its
// size, so sites see the screen they see when the person browses themselves.

/** A screen's size in CSS pixels. */
export type ScreenSize = {width: number; height: number};

// The smallest a desktop's screen is: a phone's or a tablet's isn't kept, since a desktop browser
// opening at it would be one no desktop has.
const DESKTOP = {width: 1024, height: 600};

/** This browser's screen, as sites read it. */
export function browserScreen(): ScreenSize {
	return {width: window.screen.width, height: window.screen.height};
}

// Whether this page is setting the screen already, so that the guard, which loads on every page,
// sets it once.
let settingFromBrowser = false;

/**
 * Sets the person's screen to this browser's where none is set yet and it is a desktop's, quietly
 * and once, with `save`. What fails is tried again on the next page load.
 */
export function rememberBrowserScreen(
	screen: ScreenSize | null,
	current: ScreenSize = browserScreen(),
	save: typeof setScreen = setScreen,
): void {
	if (screen !== null || settingFromBrowser) {
		return;
	}
	if (current.width < DESKTOP.width || current.height < DESKTOP.height) {
		return;
	}
	settingFromBrowser = true;
	void save(current).then((saved) => {
		if (saved.isErr()) {
			settingFromBrowser = false;
		}
	});
}

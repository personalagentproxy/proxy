/** A browser's size, in its own pixels. */
export type Viewport = {width: number; height: number};

/** A browser's size until it says: the size the browser service opens them at. */
export const DEFAULT_VIEWPORT: Viewport = {width: 1920, height: 1080};

/** The bar over the page, with its address, and the one under it, with what to do. */
export const TOP_BAR = '2.5rem';
export const BOTTOM_BAR = '3.5rem';

/**
 * The width of a tab's popup, which is its page at the browser's shape between the two bars: as
 * large as fits 95% of the window's width and 90% of its height, so nothing is left empty beside it.
 */
export function popupWidth({width, height}: Viewport): string {
	return `min(95vw, calc((90vh - ${TOP_BAR} - ${BOTTOM_BAR}) * ${width} / ${height}))`;
}

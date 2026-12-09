/** A browser's size, in its own pixels. */
export type Viewport = {width: number; height: number};

/** A browser's size until it says: the size the browser service opens them at. */
export const DEFAULT_VIEWPORT: Viewport = {width: 1920, height: 1080};

/**
 * The width of a frame at the browser's shape, as large as fits the stage it is on (a container of
 * `container-type: size`), with `above` over the picture.
 */
export function stageWidth({width, height}: Viewport, above = '0px'): string {
	return `min(100cqw, calc((100cqh - ${above}) * ${width} / ${height}))`;
}

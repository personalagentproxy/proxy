import {z} from 'zod';

/**
 * The browser protocol: how the api reaches a browser backend run as a service elsewhere
 * (`@proxy/backends/browser/remote`), and how such a service answers, one route per method of
 * the contract (`…/backend`), each a JSON body in and out, with `Authorization: Bearer <token>`:
 * - `POST /browsers` with `createBrowserBodySchema`: a new browser, running; its ref.
 * - `GET /browsers/:ref`: where the running browser is reached, `browserReachSchema`.
 * - `DELETE /browsers/:ref`: closed for good; an empty object.
 * - `GET /health`, without the token: `{ok: true}`.
 * A ref goes in the path URL-encoded. What went wrong comes as `browserErrorSchema` with the
 * status the error's kind has in the api (`ApiError`); the client takes it back to that kind.
 */

export const createBrowserBodySchema = z.object({
	/** Whose the browser is: the organization's id. */
	tenant: z.string().min(1),
	/** The id the api gave the browser's session. */
	sessionId: z.string().min(1),
	/**
	 * The screen of the person whose browser profile it is, in CSS pixels, where the api knows it:
	 * the browser opens at it, so sites see the screen they see when the person browses themselves.
	 */
	screen: z
		.object({width: z.number().int().positive(), height: z.number().int().positive()})
		.optional(),
});

export type CreateBrowserBody = z.infer<typeof createBrowserBodySchema>;

export const browserRefSchema = z.object({ref: z.string().min(1)});

export const browserReachSchema = z.object({
	/**
	 * The browser's Chrome DevTools Protocol address, a WebSocket, for the api alone: it drives the
	 * browser over it, and shows it to the person from it in the web app's own live view.
	 */
	cdpUrl: z.url(),
});

export const browserDestroyedSchema = z.object({});

export const browserHealthSchema = z.object({ok: z.literal(true)});

/** What went wrong, by the api's kind of error, with what to do next where the service says. */
export const browserErrorSchema = z.object({
	error: z.object({kind: z.string(), message: z.string().optional()}),
});

export type BrowserError = z.infer<typeof browserErrorSchema>;

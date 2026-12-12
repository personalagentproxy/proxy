import {z} from 'zod';

/**
 * The browser protocol: how the api reaches a browser backend run as a service elsewhere
 * (`@proxy/backends/browser/remote`), and how such a service answers, one route per method of
 * the contract (`…/backend`), each a JSON body in and out, with `Authorization: Bearer <token>`:
 * - `POST /browsers` with `createBrowserBodySchema`: a new browser, running; its ref, and the
 *   computer it goes out through where it was asked to (`browserCreatedSchema`).
 * - `GET /browsers/:ref`: where the running browser is reached, `browserReachSchema`.
 * - `DELETE /browsers/:ref`: closed for good; an empty object.
 * - `GET /health`, without the token: `{ok: true}`.
 * A ref goes in the path URL-encoded. What went wrong comes as `browserErrorSchema` with the
 * status the error's kind has in the api (`ApiError`); the client takes it back to that kind.
 * Browsing from the person's computer adds routes of its own (`./egress`).
 */

export const createBrowserBodySchema = z.object({
	/** Whose the browser is: the organization's id. */
	tenant: z.string().min(1),
	/** The id the api gave the browser's session. */
	sessionId: z.string().min(1),
	/**
	 * Where it's to reach the web from the person's own computer, rather than the service's: the
	 * person's id in the api, whose most recently claimed computer it goes out through. A service
	 * that can't, or finds none of theirs attached, refuses with `EGRESS_OFFLINE`; it never starts
	 * the browser going out another way.
	 */
	egress: z.object({userId: z.string().min(1)}).optional(),
});

export type CreateBrowserBody = z.infer<typeof createBrowserBodySchema>;

export const browserRefSchema = z.object({ref: z.string().min(1)});

export const browserCreatedSchema = browserRefSchema.extend({
	/** The computer the browser goes out through, where it was asked to go out through one. */
	egressDevice: z.object({id: z.string(), name: z.string()}).optional(),
});

export type BrowserCreated = z.infer<typeof browserCreatedSchema>;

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

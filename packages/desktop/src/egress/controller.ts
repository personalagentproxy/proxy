import type {Result} from 'ts-results-es';
import type {DesktopEgressStatus, EgressAttach, EgressLink} from '@proxy/contracts/egress';

import type {Link, LinkCounts, LinkEnd, LinkEvents, LinkOptions} from './link';

// When the computer is attached, and how it attaches: the link (link.ts) kept up while the person
// lets it, from a token the api mints for whoever the app is signed in as.
//
// A computer claims the person's browsing, so browsers started from then on go out through it, as
// the app starts, as browsing from it is turned on, as it wakes from sleep, as the app is signed
// in, and as the person says so from the menu bar. A link that drops is only resumed, so a flaky
// network doesn't take browsing from another computer of theirs. Unlocking the screen claims only
// where the link isn't up: claiming again on a link that is ends it, and the streams of the
// browsers going out through it, for a computer that already has the person's browsing.

/** What's asked of the api for a link: its token and where, or why there's none. */
export type FetchLink = () => Promise<Result<EgressLink, 'signed_out' | 'unreachable'>>;

export type ControllerOptions = {
	device: {id: string; name: string};
	enabled: boolean;
	fetchLink: FetchLink;
	openLink: (options: Omit<LinkOptions, 'check' | 'dial'>, events: LinkEvents) => Link;
	/** Said each time the status changes. */
	onStatus: (status: DesktopEgressStatus) => void;
	/** Whether any stream is open, as that changes. */
	onBusy?: (busy: boolean) => void;
	/** What a link did, as it ends: counts only. */
	onEnded?: (how: LinkEnd, counts: LinkCounts) => void;
	/** The waits, which tests shorten. */
	waits?: Partial<Waits>;
};

type Waits = {
	/** The wait before attaching again after `attempt` tries in a row failed. */
	retry: (attempt: number) => number;
	/** The wait before asking again while the app is signed out. */
	signedOut: number;
	/** The wait before asking again where the server offers no browsing from computers. */
	unavailable: number;
};

// One second, doubling to thirty, each wait somewhere in its upper half, so the computers a
// relay restart dropped don't all come back at once.
function backoff(attempt: number): number {
	const ceiling = Math.min(30_000, 1_000 * 2 ** attempt);
	return ceiling / 2 + (Math.random() * ceiling) / 2;
}

const WAITS: Waits = {
	retry: backoff,
	signedOut: 5 * 60_000,
	unavailable: 30 * 60_000,
};

export type Controller = {
	status: () => DesktopEgressStatus;
	/** Turns browsing from this computer on, claiming it, or off. */
	setEnabled: (enabled: boolean) => void;
	/** Claims the person's browsing for this computer, the person having asked. */
	claim: () => void;
	/** The computer goes to sleep: the link is closed rather than left to time out. */
	suspend: () => void;
	/** The computer woke. */
	resume: () => void;
	/** The screen was unlocked. */
	unlocked: () => void;
	/** The app was signed in, perhaps as someone else: it attaches again, as them. */
	signedIn: () => void;
	/** The app was signed out: the link is closed, as the token it attached with is no one's now. */
	signedOut: () => void;
	/** The app quits. */
	stop: () => void;
};

export function createController(options: ControllerOptions): Controller {
	const waits: Waits = {...WAITS, ...options.waits};
	let enabled = options.enabled;
	let state: DesktopEgressStatus['state'] = enabled ? 'connecting' : 'off';
	let link: Link | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	// Bumped by every change of course, so what an older attempt hears back is let go.
	let generation = 0;
	// Tries in a row that came to nothing, for the wait before the next.
	let attempt = 0;
	// Tokens refused in a row: the first is asked for again at once, as one runs out.
	let refused = 0;

	const status = (): DesktopEgressStatus => ({enabled, state, device: options.device});

	const setState = (next: DesktopEgressStatus['state']): void => {
		if (next === state) {
			return;
		}
		state = next;
		options.onStatus(status());
	};

	// Stops whatever is under way: the link, and any wait before the next try.
	const cancel = (): void => {
		generation += 1;
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
		link?.close();
		link = null;
		options.onBusy?.(false);
	};

	const later = (ms: number, how: EgressAttach): void => {
		timer = setTimeout(() => void attach(how), ms);
	};

	const retry = (how: EgressAttach): void => {
		later(waits.retry(attempt), how);
		attempt += 1;
	};

	const ended = (how: LinkEnd): void => {
		link = null;
		options.onBusy?.(false);
		// Another link of this computer's took over: whatever opened it has the browsing; this
		// waits for the next claim rather than taking it back.
		if (how === 'replaced') {
			setState('connecting');
			return;
		}
		if (how === 'unauthorized') {
			refused += 1;
			if (refused === 1) {
				void attach('resume');
				return;
			}
		}
		setState('connecting');
		retry('resume');
	};

	const attach = async (how: EgressAttach): Promise<void> => {
		cancel();
		if (!enabled) {
			setState('off');
			return;
		}
		const mine = generation;
		if (state !== 'online') {
			setState('connecting');
		}
		const answer = await options.fetchLink();
		if (mine !== generation) {
			return;
		}
		if (answer.isErr() && answer.error === 'signed_out') {
			setState('signed_out');
			later(waits.signedOut, 'claim');
			return;
		}
		if (answer.isErr()) {
			setState('connecting');
			retry(how);
			return;
		}
		if (!answer.value.offered) {
			setState('unavailable');
			later(waits.unavailable, 'claim');
			return;
		}
		const opened: Link = options.openLink(
			{
				url: answer.value.url,
				token: answer.value.token,
				deviceName: options.device.name,
				attach: how,
			},
			{
				attached: () => {
					if (mine !== generation) {
						return;
					}
					attempt = 0;
					refused = 0;
					setState('online');
				},
				ended: (end) => {
					options.onEnded?.(end, opened.counts());
					if (mine !== generation) {
						return;
					}
					ended(end);
				},
				streams: (open) => {
					if (mine === generation) {
						options.onBusy?.(open > 0);
					}
				},
			},
		);
		link = opened;
	};

	if (enabled) {
		void attach('claim');
	}

	return {
		status,
		setEnabled: (next) => {
			enabled = next;
			if (next) {
				void attach('claim');
				return;
			}
			cancel();
			setState('off');
		},
		claim: () => {
			if (enabled) {
				void attach('claim');
			}
		},
		suspend: () => {
			if (!enabled) {
				return;
			}
			cancel();
			setState('connecting');
		},
		resume: () => {
			if (enabled) {
				void attach('claim');
			}
		},
		unlocked: () => {
			if (enabled && state !== 'online') {
				void attach('claim');
			}
		},
		signedIn: () => {
			if (enabled) {
				void attach('claim');
			}
		},
		signedOut: () => {
			if (!enabled) {
				return;
			}
			cancel();
			setState('signed_out');
			later(waits.signedOut, 'claim');
		},
		stop: () => {
			cancel();
		},
	};
}

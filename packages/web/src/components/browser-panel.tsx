import type {BrowserView, Connection} from '@proxy/contracts/connections';
import type {FetchError} from '@proxy/utils';
import {useEffect, useState} from 'react';
import type {Result} from 'ts-results-es';
import {PillButton} from '@proxy/ui/components/pill-button';
import {closeBrowser, finishBrowser, openBrowser} from '@/client/connections-client';
import {LiveView} from '@/components/live-view';
import {SuccessLine} from '@/components/success-line';
import {useOrgSlug} from '@/hooks/use-org';
import {useReload} from '@/hooks/use-reload';
import {describeApiError} from '@/lib/loader-utils';

type Props = {
	// The person's own browser profile.
	connection: Connection;
	// The browser open on it, or what kept it from being asked for.
	browser: BrowserView | {error: string};
};

type Step = 'opening' | 'saving' | 'closing' | 'refreshing';

// What the person's last step came to, said once it did.
type Outcome = 'closed' | 'givenBack';

// The browser part of a browser profile's page, the first of its tabs, for the person whose
// profile it is: opening the profile's browser, on a blank page, to sign in to sites in it, going
// to each with its address bar, its live view taking clicks and typing as any page does; and
// taking a step an agent handed them the browser for, signing in or a code, as its reason says.
// Every close saves what the browser holds as the profile's, since it holds the sign-ins of every
// site in it: Close one they opened, or Close it one handed over; Give it back saves too, and
// gives the browser to the agent, open on the page as the person left it. Nothing is asked of the
// browser while it is shown: the person's own clicks are all it gets. The page doesn't poll: it is
// loaded again after each step, when it comes back into view, and with Refresh while an agent has
// the browser, which is how a hand-over, or the agent being done, shows.
export function BrowserPanel({connection, browser}: Props) {
	const org = useOrgSlug();
	const reload = useReload();
	const [pending, setPending] = useState<Step | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [outcome, setOutcome] = useState<Outcome | null>(null);

	// Loaded again when the page comes back into view, where a hand-over may have come meanwhile.
	useEffect(() => {
		const onVisible = () => {
			if (document.visibilityState === 'visible') {
				void reload();
			}
		};
		document.addEventListener('visibilitychange', onVisible);
		return () => document.removeEventListener('visibilitychange', onVisible);
	}, [reload]);

	// Asks the api for a step, then loads the page's data again, the browser's among it.
	const act = async (
		which: Step,
		request: () => Promise<Result<unknown, FetchError>>,
		done?: Outcome,
	) => {
		setPending(which);
		setError(null);
		setOutcome(null);
		const result = await request();
		setPending(null);
		if (result.isErr()) {
			setError(describeApiError(result.error));
			return;
		}
		setOutcome(done ?? null);
		await reload();
	};

	// Loads the browser's state again, to see whether the agent handed it over or is done with it.
	const refresh = async () => {
		setPending('refreshing');
		setError(null);
		await reload();
		setPending(null);
	};

	if ('error' in browser) {
		return <p className="text-sm text-destructive">{browser.error}</p>;
	}

	const session = browser.session;
	const said = outcome && <SuccessLine>{OUTCOMES[outcome]}</SuccessLine>;
	if (session?.controller === 'agent') {
		return (
			<div className="flex flex-col gap-2">
				{said}
				<div className="flex flex-wrap items-center justify-between gap-2">
					<p className="text-sm text-muted-foreground">
						{session.task === null
							? 'An agent is using the browser now.'
							: `The task “${session.task}” is using the browser now.`}{' '}
						Should it need you, for signing in or a code, it hands you the browser here.
					</p>
					<PillButton variant="ghost" disabled={pending !== null} onClick={() => void refresh()}>
						{pending === 'refreshing' ? 'Refreshing…' : 'Refresh'}
					</PillButton>
				</div>
				{error && <p className="text-sm text-destructive">{error}</p>}
			</div>
		);
	}

	if (session === null) {
		return (
			<div className="flex flex-col gap-2">
				{said}
				<p className="text-sm text-muted-foreground">
					Agents browse in this profile signed in as you wherever you signed in in it. Open its
					browser to sign in to a site, or again where one signed you out: you go to each with its
					address bar, and what the browser keeps of each sign-in is saved, encrypted, as it closes.
					Your passwords never are.
				</p>
				{error && <p className="text-sm text-destructive">{error}</p>}
				<div>
					<PillButton
						disabled={pending !== null}
						onClick={() => void act('opening', () => openBrowser(org, connection.id))}
					>
						{pending === 'opening' ? 'Opening the browser…' : 'Open the browser'}
					</PillButton>
				</div>
			</div>
		);
	}

	const handedOver = session.reason !== null;
	// A browser the person opened is closed by saving it, which says so where it closed before it
	// could be; one handed over is closed as the agent's own close would, saving too.
	const close = () =>
		void act(
			'closing',
			() => (handedOver ? closeBrowser(org, connection.id) : finishBrowser(org, connection.id)),
			'closed',
		);
	const giveBack = () => void act('saving', () => finishBrowser(org, connection.id), 'givenBack');
	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				{handedOver ? (
					<div className="flex flex-col gap-1">
						<p className="text-sm">
							{session.task === null
								? 'An agent handed you the browser:'
								: `The task “${session.task}” handed you the browser:`}{' '}
							<span className="font-medium">{session.reason}</span>
						</p>
						<p className="text-sm text-muted-foreground">
							Do it below, then give the browser back: the agent goes on from the page as you leave
							it. Your sign-ins are saved either way.
						</p>
					</div>
				) : (
					<p className="text-sm text-muted-foreground">
						Go to a site with the address bar below and sign in, to as many as you like, then close
						the browser: your sign-ins are saved as it closes.
					</p>
				)}
				{handedOver ? (
					<div className="flex gap-2">
						<PillButton variant="ghost" disabled={pending !== null} onClick={close}>
							{pending === 'closing' ? 'Closing…' : 'Close it'}
						</PillButton>
						<PillButton disabled={pending !== null} onClick={giveBack}>
							{pending === 'saving' ? 'Saving…' : 'Give it back'}
						</PillButton>
					</div>
				) : (
					<PillButton disabled={pending !== null} onClick={close}>
						{pending === 'closing' ? 'Saving…' : 'Close'}
					</PillButton>
				)}
			</div>
			{error && <p className="text-sm text-destructive">{error}</p>}
			<LiveView
				org={org}
				connectionId={connection.id}
				title="The profile’s browser"
				onEnded={() => void reload()}
			/>
		</div>
	);
}

const OUTCOMES: Record<Outcome, string> = {
	closed: 'Closed the browser, saving your sign-ins',
	givenBack: 'Gave the browser back to the agent, saving your sign-ins',
};

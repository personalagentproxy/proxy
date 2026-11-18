import type {BrowserView, Connection} from '@proxy/contracts/connections';
import type {FetchError} from '@proxy/utils';
import {useState} from 'react';
import type {Result} from 'ts-results-es';
import {PillButton} from '@proxy/ui/components/pill-button';
import {closeBrowser, finishBrowserSignIn, startBrowserSignIn} from '@/client/connections-client';
import {SuccessLine} from '@/components/success-line';
import {useOrgSlug} from '@/hooks/use-org';
import {useReload} from '@/hooks/use-reload';
import {describeApiError} from '@/lib/loader-utils';

type Props = {
	// The person's own website connection.
	connection: Connection;
	// The browser open on it, or what kept it from being asked for.
	browser: BrowserView | {error: string};
};

// Only ever a web address: anything else in a frame could run as this page.
function isWebAddress(address: string): boolean {
	return /^https:\/\//.test(address);
}

// The browser part of a website connection's page, the first of its tabs, for the person whose
// connection it is: signing in to the site, the first time or again, in a browser of its own shown
// here, its live view taking clicks and typing as any page does. Done saves what the browser holds
// of the sign-in as the connection's and closes it; Cancel closes it, saving nothing. Nothing is
// asked of the browser while it is shown: the person's own clicks are all it gets.
export function BrowserPanel({connection, browser}: Props) {
	const org = useOrgSlug();
	const reload = useReload();
	const [pending, setPending] = useState<'opening' | 'saving' | 'closing' | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);

	// Asks the api for a step, then loads the page's data again, the browser's among it.
	const act = async (
		which: 'opening' | 'saving' | 'closing',
		request: () => Promise<Result<unknown, FetchError>>,
		onDone?: () => void,
	) => {
		setPending(which);
		setError(null);
		setSaved(false);
		const result = await request();
		setPending(null);
		if (result.isErr()) {
			setError(describeApiError(result.error));
			return;
		}
		onDone?.();
		await reload();
	};

	if ('error' in browser) {
		return <p className="text-sm text-destructive">{browser.error}</p>;
	}

	const session = browser.session;
	if (session?.controller === 'agent') {
		return <p className="text-sm text-muted-foreground">An agent is using the browser now.</p>;
	}

	if (session === null) {
		return (
			<div className="flex flex-col gap-2">
				{saved && <SuccessLine>Signed in to {connection.account}</SuccessLine>}
				<p className="text-sm text-muted-foreground">
					{connection.signInNeeded
						? `You haven’t signed in to ${connection.account} yet. You sign in yourself, in a browser shown here; what it keeps of the sign-in is saved, and your password never is.`
						: `Signed in to ${connection.account}. Should the site sign you out, sign in again here.`}
				</p>
				{error && <p className="text-sm text-destructive">{error}</p>}
				<div>
					<PillButton
						disabled={pending !== null}
						onClick={() => void act('opening', () => startBrowserSignIn(org, connection.id))}
					>
						{pending === 'opening'
							? 'Opening the browser…'
							: connection.signInNeeded
								? 'Sign in'
								: 'Sign in again'}
					</PillButton>
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-2">
			<p className="text-sm text-muted-foreground">
				Sign in to {connection.account} below, then press Done. Nothing is saved until you do.
			</p>
			{isWebAddress(session.liveViewUrl) ? (
				<iframe
					title={`A browser open on ${connection.account}`}
					src={session.liveViewUrl}
					allow="clipboard-read; clipboard-write"
					referrerPolicy="no-referrer"
					className="h-[70vh] min-h-96 w-full rounded-xl border border-border bg-muted"
				/>
			) : (
				<p className="text-sm text-destructive">The browser’s view is not a web address.</p>
			)}
			{error && <p className="text-sm text-destructive">{error}</p>}
			<div className="flex justify-end gap-2">
				<PillButton
					variant="ghost"
					disabled={pending !== null}
					onClick={() => void act('closing', () => closeBrowser(org, connection.id))}
				>
					{pending === 'closing' ? 'Closing…' : 'Cancel'}
				</PillButton>
				<PillButton
					disabled={pending !== null}
					onClick={() =>
						void act(
							'saving',
							() => finishBrowserSignIn(org, connection.id),
							() => setSaved(true),
						)
					}
				>
					{pending === 'saving' ? 'Saving…' : 'Done'}
				</PillButton>
			</div>
		</div>
	);
}

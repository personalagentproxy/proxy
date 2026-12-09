import type {BrowserEgressView} from '@proxy/contracts/connections';
import type {DesktopEgressStatus} from '@proxy/contracts/egress';
import {Checkbox} from '@proxy/ui/components/checkbox';
import {PillButton} from '@proxy/ui/components/pill-button';
import {useEffect, useState} from 'react';
import {setBrowserEgress} from '@/client/connections-client';
import {useOrgSlug} from '@/hooks/use-org';
import {useReload} from '@/hooks/use-reload';
import {desktopEgress} from '@/lib/desktop';
import {describeApiError} from '@/lib/loader-utils';

type Props = {
	connectionId: string;
	egress: BrowserEgressView;
};

// What the desktop app's link stands at, said to the person.
const STATES: Record<DesktopEgressStatus['state'], string> = {
	off: 'Off on this computer.',
	signed_out: 'This app isn’t signed in, so it can’t carry browsing.',
	unavailable: 'Not offered on this server.',
	connecting: 'Connecting…',
	online: 'Online.',
};

// Which of the person's computers browsers start from, said in a sentence.
function computersLine(computers: BrowserEgressView['computers']): string {
	if (computers === null) {
		return 'Your computers couldn’t be checked just now.';
	}
	const [first, ...others] = computers;
	if (first === undefined) {
		return 'None of your computers is online, so no browser can start: open the Personal Agent Proxy desktop app on one and let it carry browsing.';
	}
	if (others.length === 0) {
		return `Browsers start from ${first.name}.`;
	}
	return `Browsers start from ${first.name}, the one you turned to last. Also online: ${others.map((one) => one.name).join(', ')}.`;
}

// The desktop app's word on this computer, kept as it changes; null in a browser, or an app from before it.
function useThisComputer(): DesktopEgressStatus | null {
	const [status, setStatus] = useState<DesktopEgressStatus | null>(null);
	useEffect(() => {
		const egress = desktopEgress();
		if (egress === null) {
			return;
		}
		void egress.status().then(setStatus);
		return egress.onStatus(setStatus);
	}, []);
	return status;
}

// Browsing from the person's computer, on a browser profile's page: the profile's setting, which of
// their computers browsers start from, and, in the desktop app, whether this computer carries it.
// Browsers start only while one of their computers is online; none starts going out another way.
export function BrowserEgress({connectionId, egress}: Props) {
	const org = useOrgSlug();
	const reload = useReload();
	const thisComputer = useThisComputer();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// Which computers are online changes as this one comes online: the page is told again.
	const online = thisComputer?.state === 'online';
	useEffect(() => {
		if (online) {
			void reload();
		}
	}, [online, reload]);

	const turn = async (on: boolean) => {
		setPending(true);
		setError(null);
		const result = await setBrowserEgress(org, connectionId, on);
		setPending(false);
		if (result.isErr()) {
			setError(describeApiError(result.error));
			return;
		}
		await reload();
	};

	const carry = async (enabled: boolean) => {
		const egressBridge = desktopEgress();
		if (egressBridge === null) {
			return;
		}
		await egressBridge.setEnabled(enabled);
	};

	const claim = async () => {
		const egressBridge = desktopEgress();
		if (egressBridge === null) {
			return;
		}
		await egressBridge.claim();
		await reload();
	};

	if (!egress.offered && !egress.on) {
		return null;
	}

	// Whether this computer is online but isn't the one browsers start from.
	const notChosen =
		thisComputer !== null &&
		thisComputer.state === 'online' &&
		egress.computers !== null &&
		egress.computers[0]?.id !== thisComputer.device.id;

	return (
		<div className="flex flex-col gap-2 rounded-lg border p-3">
			<div className="flex items-start gap-3">
				<span className="flex h-5 items-center">
					<Checkbox
						aria-label="Browse from your computer"
						checked={egress.on}
						disabled={pending}
						onCheckedChange={(on) => void turn(on)}
					/>
				</span>
				<span className="flex flex-col gap-1">
					<span className="text-sm font-medium">Browse from your computer</span>
					<span className="text-sm text-muted-foreground">
						This profile’s browsers reach sites through your own computer, so sites see you where
						you are, not a data centre. A browser starts only while your computer is online; none
						starts any other way. Browsers already open go on as they started.
					</span>
				</span>
			</div>
			{egress.on && <p className="text-sm">{computersLine(egress.computers)}</p>}
			{thisComputer !== null && (
				<div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
					<div className="flex items-center gap-3">
						<Checkbox
							aria-label="Let this computer carry browsing"
							checked={thisComputer.enabled}
							onCheckedChange={(enabled) => void carry(enabled)}
						/>
						<span className="text-sm">
							Let {thisComputer.device.name} carry browsing{' '}
							<span className="text-muted-foreground">· {STATES[thisComputer.state]}</span>
						</span>
					</div>
					{notChosen && (
						<PillButton variant="ghost" onClick={() => void claim()}>
							Browse from this computer
						</PillButton>
					)}
				</div>
			)}
			{error && <p className="text-sm text-destructive">{error}</p>}
		</div>
	);
}

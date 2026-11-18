import type {FetchError} from '@proxy/utils';
import {useState} from 'react';
import {useNavigate} from 'react-router';
import {PillButton} from '@proxy/ui/components/pill-button';
import {Input} from '@proxy/ui/components/input';
import {Label} from '@proxy/ui/components/label';
import {AppShell, PageTitle} from '@/components/app-shell';
import {ShareNote} from '@/components/share-choice';
import {connectWebsite} from '@/client/connections-client';
import {apiMessage} from '@/lib/api-message';
import {WEBSITE_FORM} from '@/lib/integrations';
import {useCommandEnterSubmit} from '@/hooks/use-command-enter';
import {useShareChoice} from '@/hooks/use-share-choice';
import {useOrgSlug} from '@/hooks/use-org';

// What connecting says when the api refuses the address: what is wrong with it, that the site
// isn't supported yet, or that the person has it already, each in the api's words.
function connectErrorMessage(error: FetchError): string {
	if (error.kind === 'http' && (error.status === 400 || error.status === 409)) {
		return apiMessage(error.body) ?? 'Check the address.';
	}
	return 'Something went wrong. Try again.';
}

// The website form, from the catalog's plus: the site's address alone. Connecting lands on the
// new connection's page, where the person signs in to the site in a browser shown there.
export function AddWebsitePage() {
	const org = useOrgSlug();
	const navigate = useNavigate();
	const {shared} = useShareChoice();
	const [url, setUrl] = useState('');
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const ready = url.trim() !== '';
	const form = useCommandEnterSubmit(ready && !pending);

	return (
		<AppShell title={<PageTitle>{WEBSITE_FORM.title}</PageTitle>}>
			<div className="grid gap-4">
				<ShareNote actsAs="you" />
				<p className="text-sm text-muted-foreground">{WEBSITE_FORM.intro}</p>
				<form
					ref={form}
					className="grid gap-4"
					onSubmit={async (event) => {
						event.preventDefault();
						setPending(true);
						setError(null);
						const result = await connectWebsite(org, {
							url: url.trim(),
							...(shared ? {shared} : {}),
						});
						if (result.isErr()) {
							setPending(false);
							setError(connectErrorMessage(result.error));
							return;
						}
						navigate(`/${org}/connections/${result.value.id}?added`);
					}}
				>
					<div className="grid gap-2">
						<Label htmlFor="website-url">Address</Label>
						<Input
							id="website-url"
							autoComplete="off"
							placeholder="amazon.com"
							value={url}
							onChange={(event) => setUrl(event.target.value)}
						/>
						<p className="text-sm text-muted-foreground">
							The site, such as amazon.com; the address of any page on it does too.
						</p>
					</div>
					{error && <p className="text-sm text-destructive">{error}</p>}
					<div className="flex justify-end">
						<PillButton type="submit" disabled={!ready || pending}>
							{pending ? 'Connecting…' : 'Connect'}
						</PillButton>
					</div>
				</form>
			</div>
		</AppShell>
	);
}

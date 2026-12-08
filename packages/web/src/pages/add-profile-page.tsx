import {useState} from 'react';
import {useNavigate} from 'react-router';
import {createProfile} from '@/client/connections-client';
import {AppShell, PageTitle} from '@/components/app-shell';
import {ShareNote} from '@/components/share-choice';
import {PillButton} from '@proxy/ui/components/pill-button';
import {Input} from '@proxy/ui/components/input';
import {Label} from '@proxy/ui/components/label';
import {useCommandEnterSubmit} from '@/hooks/use-command-enter';
import {useOrgSlug} from '@/hooks/use-org';
import {useShareChoice} from '@/hooks/use-share-choice';
import {describeApiError} from '@/lib/loader-utils';

// The form for a new browser profile, from the catalog's plus: a name, since its name is what tells
// it from the person's own and says to agents what it is signed in to. Making it opens its page,
// on its browser, signed in nowhere yet; who it is shared with is set there too, as any
// connection's is.
export function AddProfilePage() {
	const org = useOrgSlug();
	const navigate = useNavigate();
	const {shared} = useShareChoice();
	const [name, setName] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const ready = name.trim() !== '';
	const form = useCommandEnterSubmit(ready && !pending);

	return (
		<AppShell title={<PageTitle>New browser profile</PageTitle>}>
			<form
				ref={form}
				className="grid gap-4"
				onSubmit={async (event) => {
					event.preventDefault();
					setPending(true);
					setError(null);
					const result = await createProfile(org, {name: name.trim(), ...(shared ? {shared} : {})});
					if (result.isErr()) {
						setPending(false);
						setError(describeApiError(result.error));
						return;
					}
					navigate(`/${org}/connections/${result.value.id}`);
				}}
			>
				<ShareNote actsAs="you" />
				<p className="text-sm text-muted-foreground">
					A browser profile beside your own, for sites to keep apart from it: a team's accounts,
					another account of yours on a site. You sign in to sites in it yourself, in its browser;
					what the browser keeps of each sign-in is saved, encrypted, and your passwords never are.
					Agents read and act on pages in it, signed in as you, unless you say otherwise.
				</p>
				<div className="grid gap-2">
					<Label htmlFor="profile-name">Name</Label>
					<Input
						id="profile-name"
						autoComplete="off"
						maxLength={80}
						placeholder="Shopping"
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					<p className="text-sm text-muted-foreground">
						What this profile is called here and to agents, who go by it for which to browse in.
					</p>
				</div>
				{error && <p className="text-sm text-destructive">{error}</p>}
				<div>
					<PillButton type="submit" disabled={!ready || pending}>
						{pending ? 'Making it' : 'Make profile'}
					</PillButton>
				</div>
			</form>
		</AppShell>
	);
}

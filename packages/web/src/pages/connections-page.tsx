import type {AgentLogin} from '@proxy/contracts/agents';
import type {Connection} from '@proxy/contracts/connections';
import {
	BROWSER_INTEGRATION_ID,
	CHAT_INTEGRATION_ID,
	FILES_INTEGRATION_ID,
	SANDBOX_INTEGRATION_ID,
	VAULT_INTEGRATION_ID,
} from '@proxy/integrations';
import {ForwardIcon, PencilIcon, Trash2Icon, TriangleAlertIcon} from 'lucide-react';
import {useState} from 'react';
import {Link} from 'react-router';
import {deleteConnection, moveConnection, renameConnection} from '@/client/connections-client';
import {AppShell, PageTitle} from '@/components/app-shell';
import {AddButton} from '@/components/add-button';
import {IntegrationLogo} from '@/components/brand-logo';
import {ConfirmDialog} from '@/components/confirm-dialog';
import {MoveConnectionDialog} from '@/components/move-connection-dialog';
import {OrgNotice} from '@/components/org-notice';
import {RenameDialog} from '@/components/rename-dialog';
import {Row, RowHeader, RowList} from '@/components/row-list';
import {SideEmpty, SideToggle} from '@/components/share-toggle';
import {PersonHead, PersonHeads} from '@/components/person-heads';
import {ContextMenuItem} from '@proxy/ui/components/context-menu';
import {Tooltip, TooltipContent, TooltipTrigger} from '@proxy/ui/components/tooltip';
import {useHuman} from '@/hooks/use-human';
import {useLoaded} from '@/hooks/use-loaded';
import {useReload} from '@/hooks/use-reload';
import {useSide} from '@/hooks/use-side';
import {
	agentsWithAccess,
	connectionTitle,
	integrationOf,
	ownerOfConnection,
	sharedWithPeople,
} from '@/lib/access';
import {describeApiError, describeFetchError} from '@/lib/loader-utils';
import {manages} from '@/lib/orgs';
import type {connectionsLoader} from '@/loaders';
import {useOrgSlug} from '@/hooks/use-org';

// Widths and visibility shared by the header and every row, so the columns line up.
const CELLS = {
	account: 'hidden w-48 shrink-0 truncate text-right text-muted-foreground md:block',
	connectedBy: 'hidden w-24 shrink-0 justify-end md:flex',
	sharedWith: 'hidden w-24 shrink-0 justify-end md:flex',
	agents: 'w-20 shrink-0 text-right text-muted-foreground tabular-nums',
};

const LINK = 'text-foreground underline underline-offset-4';

// What a row's context menu is about: the connection, and whether it is being renamed, moved into
// another organization or deleted.
type Pending = {connection: Connection; action: 'rename' | 'move' | 'delete'};

// What deleting a connection from its row's menu takes with it: what a vault or a drive a member
// made holds, or, for a service connected, the access given here.
function deletingSays(connection: Connection): string {
	const made = integrationOf(connection)?.made;
	if (made) {
		return `Its ${made.holds} are deleted with it, for good, and agents lose it at once.`;
	}
	return `Agents lose access to ${connection.account} at once, and the access you gave them here is forgotten. You can connect it again later.`;
}

// A custom MCP server, and a vault or a drive a member made, have nothing else to be called.
function needsName(connection: Connection): boolean {
	const integration = integrationOf(connection);
	return integration?.custom === true || integration?.made !== undefined;
}

// The services connected in the organization open that the person uses: their own and those
// shared with them, never another member's that isn't. With anyone else in it or invited, a toggle
// picks the list, in the address as `?for=me` or `?for=everyone`: what is theirs alone, or what is
// shared, by them or with them, with every member or some by name, opening on what is theirs
// alone, the shared one showing the face of who connected each, whose account agents act as, and
// the faces of who it is shared with. The person's own vault, Sandboxes, drive, Chat and browser
// profile come first among what is theirs alone, each opening its connection's page, as every
// connection does, where what a vault, the Sandboxes or a drive holds, or a profile's browser, is
// the first tab. A right click on a row renames or deletes a connection the person may change: their own, or, as the organization's owner, one shared with every member; and, in
// someone with another organization, moves their own into it.
export function ConnectionsPage() {
	return (
		<AppShell title={<PageTitle>Connections and permissions</PageTitle>}>
			<Connections />
		</AppShell>
	);
}

function Connections() {
	const org = useOrgSlug();
	const {connections: all, agents, members} = useLoaded<typeof connectionsLoader>();
	const reload = useReload();
	const human = useHuman();
	const [pending, setPending] = useState<Pending | null>(null);
	const [error, setError] = useState<string | null>(null);
	const listed = all.filter((connection) => !connection.builtIn);
	const side = useSide(listed, {opensOnShared: false});
	if (!human) {
		return null;
	}

	// The person's built-in ones are theirs alone, so on that side.
	const builtIn = (integrationId: string) =>
		all.filter(
			(connection) =>
				connection.builtIn && connection.integrationId === integrationId && !side.shared,
		);
	const vaults = builtIn(VAULT_INTEGRATION_ID);
	const sandboxes = builtIn(SANDBOX_INTEGRATION_ID);
	const drives = builtIn(FILES_INTEGRATION_ID);
	const chats = builtIn(CHAT_INTEGRATION_ID);
	const browsers = builtIn(BROWSER_INTEGRATION_ID);

	const activeOrg = human.org;
	const connections = side.shown;
	const showingShared = side.shared;
	const renaming = pending?.action === 'rename' ? pending.connection : null;
	const moving = pending?.action === 'move' ? pending.connection : null;
	const deleting = pending?.action === 'delete' ? pending.connection : null;
	// Where the person's own connections can move: their other organizations.
	const otherOrgs = human.orgs.filter((other) => other.id !== activeOrg.id);

	return (
		<>
			<OrgNotice />
			<SideToggle
				side={side}
				orgName={activeOrg.name}
				sharedLabel="Shared"
				add={
					<AddButton
						label="Add connection"
						to={showingShared ? `/${org}/connections/new?for=everyone` : `/${org}/connections/new`}
					/>
				}
			/>
			{error && <p className="text-sm text-destructive">{error}</p>}
			<RowList
				header={
					<RowHeader>
						<span className="size-5 shrink-0" />
						<span className="min-w-0 flex-1">Service</span>
						<span className={CELLS.account}>Account</span>
						{showingShared && <span className={CELLS.connectedBy}>Connected by</span>}
						{showingShared && <span className={CELLS.sharedWith}>Shared with</span>}
						<span className={CELLS.agents}>Agents</span>
					</RowHeader>
				}
			>
				<BuiltInRow connections={vaults} agents={agents} />
				<BuiltInRow connections={sandboxes} agents={agents} />
				<BuiltInRow connections={drives} agents={agents} />
				<BuiltInRow connections={chats} agents={agents} />
				<BuiltInRow connections={browsers} agents={agents} />
				{connections.length === 0 && (
					<SideEmpty
						side={side}
						alone={
							<>
								Nothing connected yet.{' '}
								<Link to={`/${org}/connections/new`} className={LINK}>
									Add a connection
								</Link>{' '}
								or{' '}
								<Link to={`/${org}/members`} className={LINK}>
									invite people
								</Link>{' '}
								to share them with.
							</>
						}
						shared={`Nothing shared in ${activeOrg.name} yet.`}
						own={`Nothing else of your own in ${activeOrg.name} yet.`}
					/>
				)}
				{connections.map((connection) => {
					const integration = integrationOf(connection);
					return (
						<Row
							key={connection.id}
							to={`/${org}/connections/${connection.id}`}
							icon={integration && <IntegrationLogo integration={integration} />}
							title={<ConnectionName connection={connection} userId={human.user.id} />}
							cells={
								<>
									<span className={CELLS.account}>{connection.account}</span>
									{showingShared && (
										<span className={CELLS.connectedBy}>
											<PersonHead person={ownerOfConnection(connection, members)} />
										</span>
									)}
									{showingShared && (
										<span className={CELLS.sharedWith}>
											<PersonHeads people={sharedWithPeople(connection, members)} />
										</span>
									)}
									<span className={CELLS.agents}>
										{agentsWithAccess(agents, connection).length}
									</span>
								</>
							}
							menu={
								manages(human, connection) && (
									<>
										<ContextMenuItem onClick={() => setPending({connection, action: 'rename'})}>
											<PencilIcon />
											Rename
										</ContextMenuItem>
										{connection.ownerUserId === human.user.id && otherOrgs.length > 0 && (
											<ContextMenuItem onClick={() => setPending({connection, action: 'move'})}>
												<ForwardIcon />
												Move
											</ContextMenuItem>
										)}
										<ContextMenuItem
											variant="destructive"
											onClick={() => setPending({connection, action: 'delete'})}
										>
											<Trash2Icon />
											Delete
										</ContextMenuItem>
									</>
								)
							}
						/>
					);
				})}
			</RowList>
			{renaming && (
				<RenameDialog
					key={renaming.id}
					open
					title={`Rename ${connectionTitle(renaming)}`}
					description={
						needsName(renaming)
							? 'What this connection is called here and to agents.'
							: `What this connection is called here and to agents. Leave it empty to call it ${integrationOf(renaming)?.name ?? 'by its service'} again.`
					}
					initial={renaming.name ?? ''}
					allowEmpty={!needsName(renaming)}
					onClose={() => setPending(null)}
					onSave={async (name) => {
						const result = await renameConnection(org, renaming.id, name);
						if (result.isErr()) {
							return describeApiError(result.error);
						}
						await reload();
						return null;
					}}
				/>
			)}
			{moving && (
				<MoveConnectionDialog
					key={moving.id}
					title={connectionTitle(moving)}
					orgs={otherOrgs}
					onClose={() => setPending(null)}
					onMove={async (slug) => {
						const result = await moveConnection(org, moving.id, slug);
						if (result.isErr()) {
							return describeApiError(result.error);
						}
						await reload();
						return null;
					}}
				/>
			)}
			<ConfirmDialog
				open={deleting !== null}
				title={deleting ? `Delete ${connectionTitle(deleting)}?` : ''}
				description={deleting ? deletingSays(deleting) : ''}
				confirmLabel="Delete"
				destructive
				onClose={() => setPending(null)}
				onConfirm={async () => {
					if (!deleting) {
						return;
					}
					const result = await deleteConnection(org, deleting.id);
					setError(result.isErr() ? describeFetchError(result.error) : null);
					await reload();
				}}
			/>
		</>
	);
}

// The connection's name, and after it a red warning where agents can't use it at all: it has no
// sign-in, as one turned down by its service. One whose sign-in only left some actions out says so
// on its own page, the person maybe having left them out on purpose.
function ConnectionName({connection, userId}: {connection: Connection; userId: string}) {
	if (!connection.signInNeeded) {
		return connectionTitle(connection);
	}

	const who =
		connection.ownerUserId === userId
			? 'you sign'
			: `${connection.owner ?? 'whoever connected it'} signs`;
	const says = `Not signed in, so agents can't use it until ${who} in again.`;
	return (
		<span className="flex min-w-0 items-center gap-1.5">
			<span className="truncate">{connectionTitle(connection)}</span>
			<Tooltip>
				<TooltipTrigger
					render={
						<span
							tabIndex={0}
							aria-label={says}
							className="flex shrink-0 items-center text-destructive"
						/>
					}
				>
					<TriangleAlertIcon className="size-3.5" />
				</TooltipTrigger>
				<TooltipContent>{says}</TooltipContent>
			</Tooltip>
		</span>
	);
}

// The person's built-in connection of an integration as a row, their vault or their Sandboxes,
// kept in Personal Agent Proxy, so never renamed, shared or deleted, opening its connection's
// page; none without one, as an organization not offered sandboxes has.
function BuiltInRow({connections, agents}: {connections: Connection[]; agents: AgentLogin[]}) {
	const org = useOrgSlug();
	const [first] = connections;
	const integration = first && integrationOf(first);
	if (!first || !integration) {
		return null;
	}

	return (
		<Row
			to={`/${org}/connections/${first.id}`}
			icon={<IntegrationLogo integration={integration} />}
			title={connectionTitle(first)}
			cells={
				<>
					<span className={CELLS.account}>{first.account}</span>
					<span className={CELLS.agents}>{agentsWithAccess(agents, first).length}</span>
				</>
			}
		/>
	);
}

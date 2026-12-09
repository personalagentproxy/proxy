import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, requirePresent, type Experiment} from '@proxy/utils';
import {getMemberOrganization, type OrgRole} from '@proxy/db/organization';

import {addContext} from '../observability/request-context';
import type {AuthenticatedRequest} from '../server/middleware/require-auth';

/**
 * The signed-in user in the organization a request is about, named by its slug in the address
 * (`/api/orgs/:org/…`): what they see there is its shared connections and agents and their own,
 * their role says what they may change, and the experiments are the organization's. One they
 * aren't a member of is not found, as is one that doesn't exist.
 */
export type OrgViewer = {orgId: string; userId: string; slug: string; name: string; role: OrgRole; onboarded: boolean; experiments: Experiment[]};

export function requireViewer(request: AuthenticatedRequest): Promise<Result<OrgViewer, ApiError>> {
	return requireViewerOf(request.user.userId, request.params.org ?? '');
}

/** The user in the organization of the slug, as `requireViewer` has them, for what isn't an express route, as a live view's socket. */
export async function requireViewerOf(userId: string, slug: string): Promise<Result<OrgViewer, ApiError>> {
	return Do(async ($) => {
		const org = $(requirePresent($(await getMemberOrganization(userId, slug)), ApiErr.notFound('organization', slug)));
		addContext({orgId: org.id});
		return {orgId: org.id, userId, slug: org.slug, name: org.name, role: org.role, onboarded: org.onboardedAt !== null, experiments: org.experiments};
	});
}

/** The signed-in user as the owner of the organization in the address: only the owner may do this. */
export async function requireOwner(request: AuthenticatedRequest): Promise<Result<OrgViewer, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		if (viewer.role !== 'owner') {
			return $(Err(ApiErr.forbidden()));
		}
		return viewer;
	});
}

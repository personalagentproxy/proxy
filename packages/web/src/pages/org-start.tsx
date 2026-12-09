import {Navigate} from 'react-router';

/**
 * The organization's own address (`/:org`), where the app opens: Chat, which opens the person's
 * chat with the agent last active.
 */
export function OrgStart() {
	return <Navigate replace to="chat" />;
}

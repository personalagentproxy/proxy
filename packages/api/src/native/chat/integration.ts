import {alertsConnector} from './connector';
import type {ApiIntegration} from '../../connections/integration';

/** Chat, in Personal Agent Proxy itself: a member's own alerts, never connected or disconnected. */
export const CHAT_INTEGRATION: ApiIntegration = {
	id: 'chat',
	connectors: {alerts: alertsConnector},
};

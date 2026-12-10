import {cloudflareDocsConnector, cloudflareEndpointsConnector, cloudflareRequestsConnector} from '../../records/cloudflare-connector';
import type {ApiIntegration} from '../integration';
import {builtInMcpIntegration} from '../mcp/mcp-connect';
import {CLOUDFLARE_MCP} from './built-in';
import {CLOUDFLARE_ACTION_SCOPES} from './scopes';

export const CLOUDFLARE_INTEGRATION: ApiIntegration = {
	...builtInMcpIntegration(CLOUDFLARE_MCP, {requests: cloudflareRequestsConnector, endpoints: cloudflareEndpointsConnector, docs: cloudflareDocsConnector}),
	actionScopes: CLOUDFLARE_ACTION_SCOPES,
};

import {flooConnector} from '../../records/floo-connector';
import {builtInMcpIntegration} from '../mcp/mcp-connect';
import {FLOO_MCP} from './built-in';

export const FLOO_INTEGRATION = builtInMcpIntegration(FLOO_MCP, {apps: flooConnector});

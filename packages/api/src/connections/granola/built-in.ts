import {named, type BuiltInMcp} from '../mcp/built-in';
import {GRANOLA, getGranolaAccount} from './granola-mcp';

/**
 * Granola, through its MCP server, whose tools agents get as the server lists them (the catalog's
 * `GRANOLA_TOOLS`). A new Granola connection lets agents read both its notes and its transcripts
 * by default; either can be turned off, and writing turned on, on the connection's page. `tools`
 * is what a custom connection to Granola's server became when it was built in; its runs stay tool
 * runs, as agents' runs of Granola's tools are.
 */
export const GRANOLA_MCP: BuiltInMcp = {
	integrationId: 'granola',
	server: GRANOLA,
	account: named(getGranolaAccount),
	defaults: ['readNotes', 'readTranscripts'],
	tools: {
		list_meetings: {actions: ['readNotes']},
		get_meetings: {actions: ['readNotes']},
		get_meeting_transcript: {actions: ['readTranscripts']},
	},
};

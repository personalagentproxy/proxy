import {AGENT_NAME_MAX} from '@proxy/utils/agent-providers';
import {AVATAR_COLORS, lookSchema} from '@proxy/utils/harness';
import {z} from 'zod';

import {browserTabViewSchema} from './connections';

/**
 * The Chat page (`/api/orgs/:org/chat/…`): the personas the person sees in the organization,
 * their own and General, which every member does, each named and given a head, and the person's
 * own chat with each, one conversation: what is said in it.
 */

/**
 * `POST chat/personas`, `PUT chat/personas/:personaId`: a persona as the person makes or changes
 * it, a name, a head, a look in one of the colors, and what runs it in every chat: the harness,
 * by its id, and the model it answers with, one of that harness's, by its id
 * (`chatHarnessSchema`). With the harness left out, a new one gets the server's first and one
 * changed keeps its own; with the model left out, it is the harness's first, or the persona's own
 * where the harness stays. One the server hasn't got is refused.
 */
export const personaBodySchema = z.object({
	name: z.string().trim().pipe(z.string().min(1).max(AGENT_NAME_MAX)),
	look: lookSchema,
	color: z.enum(AVATAR_COLORS),
	harness: z.string().optional(),
	chatModel: z.string().optional(),
});

export type Persona = z.input<typeof personaBodySchema>;

const speakerSchema = z.enum(['person', 'assistant']);

/** A persona as the page lists it. */
export const chatPersonaSchema = z.object({
	id: z.string(),
	name: z.string(),
	look: lookSchema,
	color: z.enum(AVATAR_COLORS),
	/** The harness that runs it and the model it answers with, by their ids, as this server has them. */
	harness: z.string(),
	chatModel: z.string(),
	/** Every member's, as General is, rather than the person's own, which nobody else sees. */
	shared: z.boolean(),
	/**
	 * Whether the person may rename, reface or delete it: it is their own, or one every member sees
	 * that they made or whose organization they own. What runs it anyone who talks to it may switch
	 * (`PUT chat/personas/:personaId/model`).
	 */
	mayChange: z.boolean(),
	/** The last thing said in the person's chat with it, cut to a line, for the list; null before anything was said. */
	lastMessage: z.object({kind: speakerSchema, text: z.string(), at: z.string()}).nullable(),
	/**
	 * What the person typed in their chat with it and hasn't sent, cut to a line, for the list; null
	 * without one.
	 */
	draft: z.string().nullable(),
	/** When it was made, which stands for its last activity before anything was said. */
	createdAt: z.string(),
});

export type ChatPersona = z.infer<typeof chatPersonaSchema>;

/**
 * A harness a persona can run on, as the model switcher offers it: its id, what it is called, and
 * the models it answers with, the first its default.
 */
export const chatHarnessSchema = z.object({
	id: z.string(),
	label: z.string(),
	models: z.array(z.object({id: z.string(), label: z.string()})),
});

export type ChatHarness = z.infer<typeof chatHarnessSchema>;

/**
 * `GET chat/personas`: the organization's personas, the one last active in the person's chat with
 * it first: the last thing said in it, or, before anything was, its making; and the harnesses this
 * server has for a persona to run on, the first what a new one gets.
 */
export const personaListSchema = z.object({
	personas: z.array(chatPersonaSchema),
	harnesses: z.array(chatHarnessSchema),
});

/**
 * The persona's last answer in words in one of the person's chats, cut to a line, which may come
 * before what the person said last; whether the person hasn't seen it, the page not having shown
 * it to them with the chat open since it came (`POST chat/personas/:personaId/read`); and whether
 * the chat's turn has ended, as against one at work still, which may say more before it does: a
 * turn is told of as it ends, rather than at each thing said in it. An answer of no words, as when
 * the persona let an alert pass in silence, is none here: the one before it stays the last.
 */
export const chatAnswerSchema = z.object({
	personaId: z.string(),
	name: z.string(),
	answer: z.object({id: z.string(), text: z.string()}),
	unread: z.boolean(),
	ended: z.boolean(),
});

export type ChatAnswer = z.infer<typeof chatAnswerSchema>;

/**
 * `GET chat/answers`: the last answer in each of the person's chats that has one, as every page
 * asks every so often; it makes nothing, where `GET chat/personas` makes General.
 */
export const chatAnswersSchema = z.object({answers: z.array(chatAnswerSchema)});

/** The persona made or changed. */
export const personaAnswerSchema = z.object({persona: chatPersonaSchema});

/**
 * A file attached to what the person said: one of a drive's, by its connection and its id there,
 * at the version it held when it was attached, with its name, media type and size in bytes as
 * they were, whether a browser may show it in place, as a picture, and whether that version is
 * gone from the drive since, deleted for good, so that only its name is left.
 */
export const chatAttachmentSchema = z.object({
	connectionId: z.string(),
	fileId: z.string(),
	version: z.string(),
	name: z.string(),
	type: z.string(),
	size: z.number(),
	shown: z.boolean(),
	gone: z.boolean(),
});

export type ChatAttachment = z.infer<typeof chatAttachmentSchema>;

const MAX_MESSAGE = 20_000;

/** How many files one message carries at most. */
export const MAX_ATTACHMENTS = 10;

/** A file of a drive, by its connection, its id there and a version of it: what a message names to attach it. */
const attachmentRefSchema = z.object({
	connectionId: z.string().min(1),
	fileId: z.string().min(1),
	version: z.string().min(1),
});

/**
 * `POST chat/personas/:personaId/messages`: what the person says in the chat, and the files they
 * attach to it, each one of a drive they use, by its connection, its id and the version to attach;
 * words, files, or both. A file sits among the words where the text has a mark for it
 * (`ATTACHMENT_MARK` in `@proxy/utils/harness`), the first mark the first file's and so on; files
 * the text has no mark for come before the words. The persona is woken in the chat. `fromInput`
 * says it was sent from the chat's own input, whose draft and files go with it; a message sent from
 * elsewhere, as the command bar sends one, leaves what the person typed in the chat as it is.
 */
export const postMessageBodySchema = z
	.object({
		text: z.string().trim().max(MAX_MESSAGE),
		attachments: z.array(attachmentRefSchema).max(MAX_ATTACHMENTS).default([]),
		fromInput: z.boolean().default(false),
	})
	.refine(({text, attachments}) => text !== '' || attachments.length > 0, {
		message: 'Say something, or attach a file',
	});

/**
 * `POST chat/personas/:personaId/attachments?name=&type=`: a file put in the chat's input, its
 * body the bytes, sent as `application/octet-stream`: kept in the person's own drive, in a folder
 * of the persona's under Chats, and in the chat's input, after the files there, until the person
 * sends their next message or takes it out. Refused where the input holds as many as a message
 * carries.
 */
export const uploadAttachmentQuerySchema = z.object({
	name: z.string().trim().min(1).max(255),
	type: z.string().max(200).optional(),
});

/**
 * `DELETE chat/personas/:personaId/attachments`: takes a file out of the chat's input. The file
 * stays in its drive.
 */
export const removeAttachmentBodySchema = attachmentRefSchema;

export const uploadedAttachmentSchema = z.object({attachment: chatAttachmentSchema});

/**
 * `PUT chat/personas/:personaId/draft`: what the person has typed in the chat and not sent, in
 * place of what was kept; nothing but whitespace forgets it. The message they send from it forgets it too.
 * Where the files in the input sit among the words, each at a mark in the text
 * (`ATTACHMENT_MARK` in `@proxy/utils/harness`), `attachments` says which file each mark is, in
 * the order of the marks: the files in the input are kept in that order, any it leaves out after
 * them.
 */
export const saveDraftBodySchema = z.object({
	text: z.string().max(MAX_MESSAGE),
	attachments: z.array(attachmentRefSchema).max(MAX_ATTACHMENTS).optional(),
});

/**
 * `POST chat/personas/:personaId/read`: the persona's answer the page showed the person in the
 * chat, open, which the chat is read up to.
 */
export const markReadBodySchema = z.object({entryId: z.string().min(1)});

/**
 * What the persona is up to in the chat: at work; asleep until a time, woken then or by a message;
 * or stopped, until the person says something or an alert set in it comes.
 */
export const chatStateSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('working')}),
	z.object({kind: z.literal('asleep'), until: z.string()}),
	z.object({kind: z.literal('stopped')}),
]);

/**
 * Something said in the chat, as its page shows it: what the person said, with the files they
 * attached to it; what the persona answered, or told them as it went, with the files its words
 * show, which is what went wrong where its turn failed; or an event, an alert set in the chat that
 * came. What the persona did to get there is in the activity log, not here.
 */
export const chatMessageSchema = z.object({
	id: z.string(),
	kind: z.enum(['person', 'assistant', 'event']),
	text: z.string(),
	isError: z.boolean(),
	at: z.string(),
	attachments: z.array(chatAttachmentSchema),
	// An event in a line, as the person is shown it, its text being for the agent: an alert that
	// landed by its title and what came (api harness/alerts.ts eventLine).
	line: z.string().optional(),
});

export type ChatMessage = z.infer<typeof chatMessageSchema>;

/**
 * A tab of the person's browser profile the persona browses in for the chat (a sub-agent of it
 * does), as the chat shows it where the tab was opened, `at`, among what was said: the tab as the
 * profile's list has it, and the profile it is of, whose routes give it back, skip its step or open
 * it (`connections/:connectionId/browser/…`). Gone from the chat as the tab is closed.
 */
export const chatTabSchema = browserTabViewSchema.extend({
	connectionId: z.string(),
	at: z.string(),
});

export type ChatTab = z.infer<typeof chatTabSchema>;

/**
 * What runs a persona: the harness, by its id, and the model it answers with, one of that
 * harness's, by its id (`chatHarnessSchema`). `PUT chat/personas/:personaId/model`, with this as
 * its body, switches it from its next turn on, in every member's chat with it; anyone who talks to
 * it may, where renaming it is its maker's. One the server hasn't got is refused.
 */
export const chatModelSchema = z.object({harness: z.string(), chatModel: z.string()});

/**
 * `GET chat/personas/:personaId`: the person's chat with a persona, begun where there was none:
 * its id, which the page shows when asked for it to pass on; the persona, with what runs it as this server has it; what it is up to, and whether it is at
 * work, asleep until it wakes counting as at work, as against done for now; what was said in it,
 * in order; how many of the person's alerts come to it, those set in it to wake it; and what they
 * typed in it and haven't sent, with the files in its input; and the tabs of their browser profile
 * it browses in for them.
 */
export const chatViewSchema = z.object({
	id: z.string(),
	persona: chatPersonaSchema,
	state: chatStateSchema,
	busy: z.boolean(),
	messages: z.array(chatMessageSchema),
	alerts: z.number(),
	/** What the person typed in it and hasn't sent (`PUT chat/personas/:personaId/draft`); null without one. */
	draft: z.string().nullable(),
	/**
	 * The files the person put in its input and hasn't sent, in the order they were put there
	 * (`POST` and `DELETE chat/personas/:personaId/attachments`), kept as the draft is.
	 */
	draftAttachments: z.array(chatAttachmentSchema),
	/** The tabs it browses in for the chat, the first opened first; none where browser profiles aren't offered. */
	tabs: z.array(chatTabSchema),
});

export type ChatView = z.infer<typeof chatViewSchema>;

/**
 * `POST chat/personas/:personaId/messages`, with a body as `postMessageBodySchema`: what the
 * person says in the chat, as it shows it.
 */
export const postedMessageSchema = z.object({message: chatMessageSchema});

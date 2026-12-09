-- One conversation per chat: a member's chat with a persona runs turns itself and holds what was
-- said, as every message they post in it no longer opens a thread of the chat. The threads there
-- were, and their sub-agents, are not kept: each chat is left as it was, an empty conversation that
-- keeps what the member typed and hasn't sent, the files in its input and how far they have read
-- it, and the first message or alert after starts its log. Everything of the threads goes with
-- them, since the relations are Prisma's (schema.prisma) and no foreign key deletes anything: their
-- entries and the files of those, their jobs and what happened to them, the alerts that came back
-- to them, and the Claude Agent SDK's transcripts of their sessions. No task of theirs is left under
-- way, and no sandbox held for one. The Chat connection reads no threads any more, so the action
-- that read them goes from the agents that had it.

-- The threads of every chat, sub-agents among them: every row that is no chat.
CREATE TEMP TABLE "GoneThread" AS
SELECT t."id"
FROM "AgentThread" AS t
WHERE t."parentThreadId" IS NOT NULL OR t."subAgentOfId" IS NOT NULL;

-- Their tasks, each thread's own and every sub-task of those at any depth.
CREATE TEMP TABLE "GoneTask" AS
WITH RECURSIVE "tree" AS (
	SELECT task."id"
	FROM "AgentTask" AS task
	JOIN "AgentThread" AS t ON t."taskId" = task."id"
	JOIN "GoneThread" AS g ON g."id" = t."id"
	UNION
	SELECT sub."id"
	FROM "AgentTask" AS sub
	JOIN "tree" AS parent ON sub."parentId" = parent."id"
)
SELECT "id" FROM "tree";

-- No task of theirs is left under way: each still open is finished, as finishing a task finishes
-- its sub-tasks (db/task.ts). One left open keeps when it ended, 20 minutes after anything was last
-- done for it (@proxy/utils/tasks); one under way ends now.
UPDATE "AgentTask" AS task
SET "finishedAt" = LEAST(now() AT TIME ZONE 'UTC', task."lastActiveAt" + interval '20 minutes'),
	"lastActiveAt" = CASE
		WHEN task."lastActiveAt" + interval '20 minutes' > now() AT TIME ZONE 'UTC' THEN now() AT TIME ZONE 'UTC'
		ELSE task."lastActiveAt"
	END
FROM "GoneTask" AS gone
WHERE task."id" = gone."id" AND task."finishedAt" IS NULL;

-- A sandbox one of those tasks held is free again, as it is once its task is finished.
UPDATE "Sandbox" AS s
SET "heldByTaskId" = NULL, "heldAt" = NULL, "updatedAt" = now() AT TIME ZONE 'UTC'
FROM "GoneTask" AS gone
WHERE s."heldByTaskId" = gone."id";

-- Text read as JSON, null where it is none: a harness's session is as the harness wrote it.
-- Postgres has `pg_input_is_valid` for this from 16 on, and the server runs on older ones too.
CREATE FUNCTION pg_temp.session_jsonb("value" text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
	RETURN "value"::jsonb;
EXCEPTION WHEN data_exception THEN
	RETURN NULL;
END;
$$;

-- The Claude Agent SDK's transcripts of their sessions, kept under each session's id.
DELETE FROM "AgentHarnessTranscript" AS h
USING "AgentThread" AS t
JOIN "GoneThread" AS g ON g."id" = t."id"
CROSS JOIN LATERAL (SELECT pg_temp.session_jsonb(t."harnessSession") AS "value") AS kept
WHERE jsonb_typeof(kept."value") = 'object' AND h."sessionId" = kept."value"->>'id';

-- The alerts that came back to them: every alert, set in a thread, as only a thread ran turns.
DELETE FROM "AgentAlert" AS a
USING "GoneThread" AS g
WHERE a."threadId" = g."id" OR a."setInThreadId" = g."id";

DELETE FROM "AgentThread" AS t
USING "GoneThread" AS g
WHERE t."id" = g."id";

-- Each chat starts its log afresh. Every log there was is a thread's, as a chat ran no turns, so
-- every entry goes, with the files attached to it, and every job, with what happened to it: those
-- of the threads, and any a thread deleted before left behind. The files in a chat's input, which
-- have no entry, stay.
DELETE FROM "AgentJobEvent";
DELETE FROM "AgentJob";
DELETE FROM "AgentEntryAttachment" WHERE "entryId" IS NOT NULL;
DELETE FROM "AgentEntry";

-- Nothing of a chat is read yet, it has no task until something sets its agent working, and it runs
-- on its persona's harness and model, whatever a thread had picked.
UPDATE "AgentThread"
SET "taskId" = NULL,
	"readSeq" = 0,
	"harness" = NULL,
	"harnessSession" = NULL,
	"chosenHarness" = NULL,
	"chosenModel" = NULL,
	"updatedAt" = now() AT TIME ZONE 'UTC'
WHERE "taskId" IS NOT NULL
	OR "readSeq" <> 0
	OR "harness" IS NOT NULL
	OR "harnessSession" IS NOT NULL
	OR "chosenHarness" IS NOT NULL
	OR "chosenModel" IS NOT NULL;

-- The Chat connection's action that read the threads, gone from the catalog: no agent has it on,
-- and no connection gives it by default.
DELETE FROM "AgentGrant" AS g
USING "Connection" AS c
WHERE g."connectionId" = c."id" AND c."integrationId" = 'chat' AND g."actionId" = 'readThreads';

DELETE FROM "ConnectionDefault" AS d
USING "Connection" AS c
WHERE d."connectionId" = c."id" AND c."integrationId" = 'chat' AND d."actionId" = 'readThreads';

DROP FUNCTION pg_temp.session_jsonb(text);
DROP TABLE "GoneTask";
DROP TABLE "GoneThread";

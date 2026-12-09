-- What only threads of a chat had, now that each chat is one conversation (v078): which chat a
-- thread was of, its title's maker, where it stood, whether it was archived or opened by an alert
-- and what ran it; and of an alert, the thread it came back to, the thread it was set in and how a
-- watch split what it found. Nothing reads them any more.
--
-- A row that still names a chat as its parent is a thread an instance running before v078 wrote
-- while it was rolled out, or a sub-agent of one, as those named their thread's chat too. It goes,
-- as v078 deleted every thread, with everything of it, since the relations are Prisma's
-- (schema.prisma) and no foreign key deletes anything: its entries and the files of those, its
-- jobs and what happened to them, the alerts that came back to it or were set in it, and the Claude
-- Agent SDK's transcript of its session. No task of its is left under way, and no sandbox held for
-- one.

-- Those threads, and any sub-agent of one at any depth.
CREATE TEMP TABLE "GoneThread" AS
WITH RECURSIVE "tree" AS (
	SELECT t."id"
	FROM "AgentThread" AS t
	WHERE t."parentThreadId" IS NOT NULL
	UNION
	SELECT sub."id"
	FROM "AgentThread" AS sub
	JOIN "tree" AS parent ON sub."subAgentOfId" = parent."id"
)
SELECT "id" FROM "tree";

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

-- The alerts that came back to them or were set in them. Since v078 an alert comes back to the
-- chat it was set in, its `threadId` the chat too, so one whose `threadId` is another was an old
-- instance's, set in a thread.
DELETE FROM "AgentAlert" AS a
WHERE a."threadId" <> a."chatId"
	OR a."chatId" IN (SELECT "id" FROM "GoneThread")
	OR a."setInThreadId" IN (SELECT "id" FROM "GoneThread");

-- Their logs: every entry, with the files attached to it and those in their input, and every job,
-- with what happened to it.
DELETE FROM "AgentJobEvent" AS e
USING "GoneThread" AS g
WHERE e."threadId" = g."id";

DELETE FROM "AgentJob" AS j
USING "GoneThread" AS g
WHERE j."threadId" = g."id";

DELETE FROM "AgentEntryAttachment" AS a
USING "GoneThread" AS g
WHERE a."threadId" = g."id";

DELETE FROM "AgentEntry" AS e
USING "GoneThread" AS g
WHERE e."threadId" = g."id";

DELETE FROM "AgentThread" AS t
USING "GoneThread" AS g
WHERE t."id" = g."id";

DROP FUNCTION pg_temp.session_jsonb(text);
DROP TABLE "GoneTask";
DROP TABLE "GoneThread";

-- DropIndex
DROP INDEX "AgentAlert_threadId_idx";

-- DropIndex
DROP INDEX "AgentAlert_setInThreadId_idx";

-- DropIndex
DROP INDEX "AgentThread_parentThreadId_idx";

-- AlterTable
ALTER TABLE "AgentAlert" DROP COLUMN "setInThreadId",
DROP COLUMN "split",
DROP COLUMN "threadId";

-- AlterTable
ALTER TABLE "AgentThread" DROP COLUMN "archived",
DROP COLUMN "chosenHarness",
DROP COLUMN "openedByAlert",
DROP COLUMN "parentThreadId",
DROP COLUMN "summary",
DROP COLUMN "summarySeq",
DROP COLUMN "titleWritten",
DROP COLUMN "waitingForMember";

-- DropEnum
DROP TYPE "AlertSplit";

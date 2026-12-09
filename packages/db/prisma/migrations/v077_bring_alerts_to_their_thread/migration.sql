-- An alert only ever comes back to the thread it was set in: those that opened a new thread in
-- the chat each time are gone, and every alert names its thread. Nothing writes `setInThreadId` or
-- `split` any more; they are dropped once no instance running reads them.

-- DeleteRows
DELETE FROM "AgentAlert" WHERE "threadId" IS NULL;

-- AlterTable
ALTER TABLE "AgentAlert" ALTER COLUMN "threadId" SET NOT NULL;

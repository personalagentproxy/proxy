-- A browser profile's tab notes the built-in agent's thread whose call opened it, for the chat it
-- works for to show it.

-- AlterTable
ALTER TABLE "BrowserSession" ADD COLUMN     "threadId" TEXT;

-- A tab open now whose task is still its thread's is that thread's.
UPDATE "BrowserSession" s SET "threadId" = t."id" FROM "AgentThread" t WHERE t."taskId" = s."taskId" AND t."agentId" = s."agentId";

-- CreateIndex
CREATE INDEX "BrowserSession_threadId_idx" ON "BrowserSession"("threadId");

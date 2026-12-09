-- A browser profile's tabs, detached from tasks: each its agent's, which drives it by the tab's id,
-- the task it was opened for kept only to show it with; put to sleep when left unused, the row kept
-- with the page it was at, and opened there again by its next use.

-- CreateEnum
CREATE TYPE "BrowserState" AS ENUM ('running', 'asleep');

-- DropIndex
DROP INDEX "BrowserSession_connectionId_taskId_key";

-- DropIndex
DROP INDEX "BrowserSession_controller_lastUsedAt_idx";

-- AlterTable
ALTER TABLE "BrowserSession" ADD COLUMN     "agentId" TEXT,
ADD COLUMN     "state" "BrowserState" NOT NULL DEFAULT 'running',
ADD COLUMN     "title" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "unread" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "url" TEXT NOT NULL DEFAULT '',
ALTER COLUMN "backendId" DROP NOT NULL,
ALTER COLUMN "backendRef" DROP NOT NULL,
ALTER COLUMN "targetId" DROP NOT NULL;

-- A task's tab open now is its task's agent's.
UPDATE "BrowserSession" s SET "agentId" = t."agentId" FROM "AgentTask" t WHERE t."id" = s."taskId";

-- One whose task is gone has no agent to drive it or give it back to: the person's own, to close.
UPDATE "BrowserSession" SET "controller" = 'person', "reason" = NULL WHERE "agentId" IS NULL;

-- CreateIndex
CREATE INDEX "BrowserSession_connectionId_idx" ON "BrowserSession"("connectionId");

-- CreateIndex
CREATE INDEX "BrowserSession_agentId_idx" ON "BrowserSession"("agentId");

-- CreateIndex
CREATE INDEX "BrowserSession_state_lastUsedAt_idx" ON "BrowserSession"("state", "lastUsedAt");

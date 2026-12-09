-- A browser profile's browser, at most one a profile, run by the server's browser backend, and its
-- tabs: each a task's, which its agent browses in, or a member's own, by the id the browser gives
-- it. The tabs share the browser's one cookie store, so many tasks browse a profile at once.

-- CreateEnum
CREATE TYPE "BrowserController" AS ENUM ('agent', 'person');

-- CreateTable
CREATE TABLE "BrowserSession" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "backendId" TEXT NOT NULL,
    "backendRef" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrowserSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BrowserTab" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "heldByTaskId" TEXT,
    "openedByUserId" TEXT,
    "controller" "BrowserController" NOT NULL,
    "reason" TEXT,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrowserTab_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BrowserProfileLock" (
    "connectionId" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "heldUntil" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrowserProfileLock_pkey" PRIMARY KEY ("connectionId")
);

-- CreateIndex
CREATE UNIQUE INDEX "BrowserSession_connectionId_key" ON "BrowserSession"("connectionId");

-- CreateIndex
CREATE INDEX "BrowserSession_orgId_idx" ON "BrowserSession"("orgId");

-- CreateIndex
CREATE INDEX "BrowserTab_heldByTaskId_idx" ON "BrowserTab"("heldByTaskId");

-- CreateIndex
CREATE INDEX "BrowserTab_controller_lastUsedAt_idx" ON "BrowserTab"("controller", "lastUsedAt");

-- CreateIndex
CREATE UNIQUE INDEX "BrowserTab_sessionId_targetId_key" ON "BrowserTab"("sessionId", "targetId");


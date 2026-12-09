-- The browsers of browser profiles, run by the server's browser backend: each a task's own, or one
-- the person opened to sign in to sites, started with the profile's sign-ins and saving back what
-- it changed of them; and who is starting a task's browser, so calls of one task at once start one.

-- CreateEnum
CREATE TYPE "BrowserController" AS ENUM ('agent', 'person');

-- CreateTable
CREATE TABLE "BrowserSession" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "taskId" TEXT,
    "controller" "BrowserController" NOT NULL,
    "reason" TEXT,
    "backendId" TEXT NOT NULL,
    "backendRef" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "synced" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrowserSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BrowserLock" (
    "key" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "heldUntil" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrowserLock_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "BrowserSession_orgId_idx" ON "BrowserSession"("orgId");

-- CreateIndex
CREATE INDEX "BrowserSession_controller_lastUsedAt_idx" ON "BrowserSession"("controller", "lastUsedAt");

-- CreateIndex
CREATE UNIQUE INDEX "BrowserSession_connectionId_taskId_key" ON "BrowserSession"("connectionId", "taskId");


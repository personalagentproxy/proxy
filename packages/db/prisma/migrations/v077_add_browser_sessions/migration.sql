-- CreateEnum
CREATE TYPE "BrowserController" AS ENUM ('agent', 'person');

-- CreateTable
CREATE TABLE "BrowserSession" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "backendId" TEXT NOT NULL,
    "backendRef" TEXT NOT NULL,
    "heldByTaskId" TEXT,
    "heldAt" TIMESTAMP(3),
    "controller" "BrowserController" NOT NULL,
    "reason" TEXT,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrowserSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BrowserSession_connectionId_key" ON "BrowserSession"("connectionId");

-- CreateIndex
CREATE INDEX "BrowserSession_orgId_idx" ON "BrowserSession"("orgId");

-- CreateIndex
CREATE INDEX "BrowserSession_controller_lastUsedAt_idx" ON "BrowserSession"("controller", "lastUsedAt");


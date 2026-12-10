-- A browser profile's tab notes the built-in agent's thread waiting on it while the person has it,
-- to be woken as they give it back or close it.

-- AlterTable
ALTER TABLE "BrowserSession" ADD COLUMN     "wakeThreadId" TEXT;

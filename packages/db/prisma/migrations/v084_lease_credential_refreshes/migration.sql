-- A connection notes until when a server holds the refresh of its credential's tokens, so the
-- others wait for what it saves.

-- AlterTable
ALTER TABLE "Connection" ADD COLUMN     "credentialRefreshingUntil" TIMESTAMP(3);

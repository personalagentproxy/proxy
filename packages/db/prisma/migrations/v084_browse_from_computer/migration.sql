-- Browsing from the profile owner's computer: whether a browser profile's browsers reach the web
-- through its owner's computer, and which computer each browser started that way goes out through.

-- AlterTable
ALTER TABLE "BrowserSession" ADD COLUMN     "egressDeviceId" TEXT,
ADD COLUMN     "egressDeviceName" TEXT;

-- AlterTable
ALTER TABLE "Connection" ADD COLUMN     "browseFromComputer" BOOLEAN NOT NULL DEFAULT false;

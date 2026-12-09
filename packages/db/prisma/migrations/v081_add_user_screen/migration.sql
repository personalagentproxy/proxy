-- The person's screen size, which the browsers of their browser profiles open at.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "screenHeight" INTEGER,
ADD COLUMN     "screenWidth" INTEGER;

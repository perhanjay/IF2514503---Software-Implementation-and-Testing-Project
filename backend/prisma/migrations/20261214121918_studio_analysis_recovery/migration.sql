-- CreateEnum
CREATE TYPE "StudioJobOperation" AS ENUM ('REPAIR', 'CLASSIFY', 'DIAGNOSE');

-- AlterTable
ALTER TABLE "studio_repair_jobs" ADD COLUMN     "operation" "StudioJobOperation" NOT NULL DEFAULT 'REPAIR',
ALTER COLUMN "mode" DROP NOT NULL;

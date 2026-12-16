-- CreateEnum
CREATE TYPE "StudioRepairJobStatus" AS ENUM ('PROCESSING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "studio_repair_jobs" (
    "session_id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "previous_status" "SessionStatus" NOT NULL,
    "status" "StudioRepairJobStatus" NOT NULL,
    "tokens_charged" INTEGER NOT NULL,
    "lease_until" TIMESTAMP(3),
    "result" JSONB NOT NULL DEFAULT '{}',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_repair_jobs_pkey" PRIMARY KEY ("session_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "studio_repair_jobs_job_id_key" ON "studio_repair_jobs"("job_id");

-- CreateIndex
CREATE INDEX "studio_repair_jobs_status_lease_until_idx" ON "studio_repair_jobs"("status", "lease_until");

-- AddForeignKey
ALTER TABLE "studio_repair_jobs" ADD CONSTRAINT "studio_repair_jobs_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

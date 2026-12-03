-- Task 9 (ADR 020): a video's renditions and audio track, one row per child queue job.
-- A new table: safe on a database that already has rows.

-- CreateEnum
CREATE TYPE "processing_task_kind" AS ENUM ('rendition', 'audio');

-- CreateTable
CREATE TABLE "processing_tasks" (
    "id" TEXT NOT NULL,
    "processing_job_id" TEXT NOT NULL,
    "kind" "processing_task_kind" NOT NULL,
    "name" TEXT NOT NULL,
    "status" "processing_job_status" NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "progress" INTEGER NOT NULL DEFAULT 0,
    "weight" INTEGER NOT NULL,
    "spec" JSONB NOT NULL,
    "result" JSONB,
    "error_code" TEXT,
    "waiting_for_disk_since" TIMESTAMPTZ(3),
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "processing_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "processing_tasks_processing_job_id_idx" ON "processing_tasks"("processing_job_id");

-- AddForeignKey
ALTER TABLE "processing_tasks" ADD CONSTRAINT "processing_tasks_processing_job_id_fkey" FOREIGN KEY ("processing_job_id") REFERENCES "processing_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;


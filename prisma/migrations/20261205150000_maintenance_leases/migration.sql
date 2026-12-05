-- Maintenance and reconciliation (Task 14, ADR 025): one runner per scheduled job, and how many
-- lost jobs a processing job replaces. Safe on tables with rows (the new column has a default).

-- AlterTable
ALTER TABLE "processing_jobs" ADD COLUMN     "recovery_count" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "maintenance_leases" (
    "name" TEXT NOT NULL,
    "owner" TEXT,
    "leased_until" TIMESTAMPTZ(3),
    "last_started_at" TIMESTAMPTZ(3),
    "last_finished_at" TIMESTAMPTZ(3),
    "last_result" TEXT,

    CONSTRAINT "maintenance_leases_pkey" PRIMARY KEY ("name")
);


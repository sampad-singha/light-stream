-- Task 5: upload sessions keep their part layout, storage's multipart upload id, the declared
-- file name, and the create request's Idempotency-Key (unique per caller, ADR 016).
--
-- Works on a non-empty table: the new required columns are added nullable, rows from before
-- this migration (dev and test databases only; there is no production data yet) get
-- placeholder values, and only then become NOT NULL.

-- AlterTable
ALTER TABLE "upload_sessions" ADD COLUMN     "created_by" TEXT,
ADD COLUMN     "file_name" TEXT,
ADD COLUMN     "idempotency_key" TEXT,
ADD COLUMN     "part_count" INTEGER,
ADD COLUMN     "part_size_bytes" BIGINT,
ADD COLUMN     "storage_upload_id" TEXT;

-- Backfill earlier rows. The session id is unique, so it is a collision-free placeholder key.
UPDATE "upload_sessions"
SET "created_by" = 'unknown',
    "file_name" = 'source',
    "idempotency_key" = "id"
WHERE "created_by" IS NULL;

UPDATE "upload_sessions"
SET "part_size_bytes" = "expected_size_bytes",
    "part_count" = 1
WHERE "mode" = 'multipart' AND "part_size_bytes" IS NULL;

ALTER TABLE "upload_sessions" ALTER COLUMN "created_by" SET NOT NULL,
ALTER COLUMN "file_name" SET NOT NULL,
ALTER COLUMN "idempotency_key" SET NOT NULL;

-- Part layout and storage upload id exist exactly for multipart sessions.
-- (Prisma doesn't model CHECK constraints; it leaves this one alone.)
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_part_layout_check" CHECK (
  ("mode" = 'single' AND "part_size_bytes" IS NULL AND "part_count" IS NULL AND "storage_upload_id" IS NULL)
  OR ("mode" = 'multipart' AND "part_size_bytes" > 0 AND "part_count" BETWEEN 1 AND 10000)
);

-- CreateIndex
CREATE UNIQUE INDEX "upload_sessions_created_by_idempotency_key_key" ON "upload_sessions"("created_by", "idempotency_key");

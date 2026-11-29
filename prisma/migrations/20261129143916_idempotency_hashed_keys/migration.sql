/*
  Warnings:

  - The primary key for the `idempotency_records` table will be changed. If it partially fails, the table could be left without primary key constraint.
  - You are about to drop the column `key` on the `idempotency_records` table. All the data in the column will be lost.
  - Added the required column `key_hash` to the `idempotency_records` table without a default value. This is not possible if the table is not empty.

*/
-- Idempotency records live at most IDEMPOTENCY_RETENTION_HOURS (24 h) and their key can't be
-- recomputed from SQL (it is hashed over UTF-16 code units in the app), so existing rows are
-- cleared rather than converted. Worst case after a deploy: one retry runs its handler again.
DELETE FROM "idempotency_records";

-- AlterTable
ALTER TABLE "idempotency_records" DROP CONSTRAINT "idempotency_records_pkey",
DROP COLUMN "key",
ADD COLUMN     "key_hash" TEXT NOT NULL,
ALTER COLUMN "response" SET DATA TYPE TEXT,
ADD CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("key_hash");

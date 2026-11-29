/*
  Warnings:

  - The primary key for the `idempotency_records` table will be changed. If it partially fails, the table could be left without primary key constraint.
  - You are about to drop the column `request_hash` on the `idempotency_records` table. All the data in the column will be lost.
  - You are about to drop the column `response_body` on the `idempotency_records` table. All the data in the column will be lost.
  - You are about to drop the column `response_status` on the `idempotency_records` table. All the data in the column will be lost.
  - You are about to drop the column `scope` on the `idempotency_records` table. All the data in the column will be lost.
  - You are about to drop the column `state` on the `idempotency_records` table. All the data in the column will be lost.
  - Added the required column `fingerprint` to the `idempotency_records` table without a default value. This is not possible if the table is not empty.

*/
-- Records written under the old (scope, key) layout can't be read by the new store: its keys
-- are built differently, so they would never match. Clear them before the key changes, or
-- two scopes sharing a client key would violate the new primary key.
DELETE FROM "idempotency_records";

-- AlterTable
ALTER TABLE "idempotency_records" DROP CONSTRAINT "idempotency_records_pkey",
DROP COLUMN "request_hash",
DROP COLUMN "response_body",
DROP COLUMN "response_status",
DROP COLUMN "scope",
DROP COLUMN "state",
ADD COLUMN     "fingerprint" TEXT NOT NULL,
ADD COLUMN     "owner" TEXT,
ADD COLUMN     "response" JSONB,
ADD CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("key");

-- DropEnum
DROP TYPE "idempotency_state";

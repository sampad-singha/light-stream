-- Task 8 (ADR 019): the real type found in the bytes, and output kinds for files and original images.
-- Additive only: safe on a table that already has rows.

-- AlterEnum (PostgreSQL 12+ allows several ADD VALUE in one migration)
ALTER TYPE "asset_output_kind" ADD VALUE IF NOT EXISTS 'file';
ALTER TYPE "asset_output_kind" ADD VALUE IF NOT EXISTS 'image_original';

-- AlterTable
ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "detected_content_type" TEXT;

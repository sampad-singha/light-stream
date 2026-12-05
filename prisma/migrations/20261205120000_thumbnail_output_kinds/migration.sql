-- Task 10 (ADR 021): thumbnails are sheets plus a WebVTT index. No row ever had kind
-- thumbnail_strip (nothing produced one), and a rename keeps any that might.

ALTER TYPE "asset_output_kind" RENAME VALUE 'thumbnail_strip' TO 'thumbnail_sheet';
ALTER TYPE "asset_output_kind" ADD VALUE IF NOT EXISTS 'thumbnail_vtt' AFTER 'thumbnail_sheet';

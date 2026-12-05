-- References, deletion and storage lifecycle (Task 13, ADR 024). Written by hand so it works
-- on a table with rows: the new NOT NULL column is filled before the constraint is added.

-- Main's records that use an asset; "attached" = at least one.
CREATE TABLE "asset_references" (
    "asset_id" TEXT NOT NULL,
    "ref_type" TEXT NOT NULL,
    "ref_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "asset_references_pkey" PRIMARY KEY ("asset_id","ref_type","ref_id")
);

ALTER TABLE "asset_references" ADD CONSTRAINT "asset_references_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The attach endpoint never shipped (it answered 501), so no asset should be attached. If one
-- is anyway, it keeps a reference, so it is never collected by mistake.
INSERT INTO "asset_references" ("asset_id", "ref_type", "ref_id", "created_at")
SELECT "id", 'legacy', 'attached-flag', now() FROM "assets" WHERE "attached";

ALTER TABLE "assets" DROP COLUMN "attached";

-- When the status last changed (readyAt / failedAt for GC; deletingSince for the delete job),
-- and when the last reference was removed.
ALTER TABLE "assets"
ADD COLUMN "last_detached_at" TIMESTAMPTZ(3),
ADD COLUMN "status_changed_at" TIMESTAMPTZ(3);

UPDATE "assets" SET "status_changed_at" = "updated_at";
ALTER TABLE "assets" ALTER COLUMN "status_changed_at" SET NOT NULL;

CREATE INDEX "assets_status_status_changed_at_idx" ON "assets"("status", "status_changed_at");

-- Outbox events outlive their asset (asset.deleted, the tombstone purge): no foreign key.
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_asset_id_fkey";

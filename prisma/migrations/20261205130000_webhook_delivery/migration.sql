-- Webhook delivery (Task 11, ADR 022). Written by hand so it works on a table with rows:
-- the enum value and the column are renamed (Prisma's diff would recreate them), and the new
-- NOT NULL column is filled before the constraint is added.

-- "published" becomes "sent", the word the delivery uses.
ALTER TYPE "outbox_event_status" RENAME VALUE 'published' TO 'sent';
ALTER TABLE "outbox_events" RENAME COLUMN "published_at" TO "sent_at";

ALTER TABLE "outbox_events"
ADD COLUMN "correlation_id" TEXT,
ADD COLUMN "dead_at" TIMESTAMPTZ(3),
ADD COLUMN "delivery_started_at" TIMESTAMPTZ(3),
ADD COLUMN "last_status_code" INTEGER,
ADD COLUMN "lease_owner" TEXT,
ADD COLUMN "leased_until" TIMESTAMPTZ(3);

UPDATE "outbox_events" SET "delivery_started_at" = "created_at";
ALTER TABLE "outbox_events" ALTER COLUMN "delivery_started_at" SET NOT NULL;

-- Only the six published event types are kept: queued and deleting are internal steps,
-- never sent to Main (ADR 022 §4).
DELETE FROM "outbox_events" WHERE "event_type" IN ('asset.queued', 'asset.deleting');

-- The payload is now the webhook's "data", exactly as sent: no "from", and the ready facts
-- (ADR 021) at the top level instead of under "data". Older rows are reshaped to match.
UPDATE "outbox_events"
SET "payload" = jsonb_strip_nulls(("payload" - 'from' - 'data') || COALESCE("payload" -> 'data', '{}'::jsonb))
WHERE "payload" ? 'from';

-- CreateIndex
CREATE INDEX "outbox_events_occurred_at_idx" ON "outbox_events"("occurred_at");

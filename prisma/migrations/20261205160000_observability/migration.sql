-- Task 15 (ADR 026): observability.

-- The trace context of the change that wrote each event (W3C traceparent / tracestate), sent
-- with its webhook so Main continues the same trace. Older rows have none.
ALTER TABLE "outbox_events" ADD COLUMN "trace_parent" TEXT;
ALTER TABLE "outbox_events" ADD COLUMN "trace_state" TEXT;

-- When each maintenance job last finished without error: "not finished within 3 of its
-- intervals" alerts on it. Seeded from the last finish when that run didn't fail.
ALTER TABLE "maintenance_leases" ADD COLUMN "last_succeeded_at" TIMESTAMPTZ(3);
UPDATE "maintenance_leases"
SET "last_succeeded_at" = "last_finished_at"
WHERE "last_finished_at" IS NOT NULL
  AND ("last_result" IS NULL OR "last_result" NOT LIKE 'failed:%');

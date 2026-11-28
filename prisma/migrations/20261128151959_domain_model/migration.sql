-- CreateEnum
CREATE TYPE "asset_type" AS ENUM ('video', 'document', 'image', 'file');

-- CreateEnum
CREATE TYPE "asset_status" AS ENUM ('pending_upload', 'uploaded', 'queued', 'processing', 'ready', 'failed', 'expired', 'deleting', 'deleted');

-- CreateEnum
CREATE TYPE "upload_mode" AS ENUM ('single', 'multipart');

-- CreateEnum
CREATE TYPE "upload_session_state" AS ENUM ('open', 'completed', 'expired', 'aborted');

-- CreateEnum
CREATE TYPE "processing_pipeline" AS ENUM ('video', 'document', 'image', 'file');

-- CreateEnum
CREATE TYPE "processing_job_status" AS ENUM ('queued', 'running', 'succeeded', 'failed');

-- CreateEnum
CREATE TYPE "asset_output_kind" AS ENUM ('hls_master', 'hls_rendition', 'poster', 'thumbnail_strip', 'audio', 'document', 'image_variant');

-- CreateEnum
CREATE TYPE "outbox_event_status" AS ENUM ('pending', 'published', 'dead');

-- CreateEnum
CREATE TYPE "idempotency_state" AS ENUM ('in_progress', 'completed');

-- CreateTable
CREATE TABLE "assets" (
    "id" TEXT NOT NULL,
    "type" "asset_type" NOT NULL,
    "status" "asset_status" NOT NULL,
    "version" INTEGER NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "error_code" TEXT,
    "attached" BOOLEAN NOT NULL DEFAULT false,
    "profile_version" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "upload_sessions" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "mode" "upload_mode" NOT NULL,
    "state" "upload_session_state" NOT NULL,
    "object_key" TEXT NOT NULL,
    "expected_size_bytes" BIGINT NOT NULL,
    "expected_content_type" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "upload_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processing_jobs" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "pipeline" "processing_pipeline" NOT NULL,
    "status" "processing_job_status" NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "checkpoints" JSONB NOT NULL DEFAULT '[]',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "error_code" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "processing_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_outputs" (
    "id" TEXT NOT NULL,
    "asset_id" TEXT NOT NULL,
    "kind" "asset_output_kind" NOT NULL,
    "object_key" TEXT NOT NULL,
    "profile_version" INTEGER,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "asset_outputs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "schema_version" INTEGER NOT NULL,
    "asset_id" TEXT NOT NULL,
    "asset_version" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "outbox_event_status" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL,
    "published_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbox_messages" (
    "source" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "inbox_messages_pkey" PRIMARY KEY ("source","message_id")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "state" "idempotency_state" NOT NULL,
    "response_status" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("scope","key")
);

-- CreateIndex
CREATE INDEX "assets_status_updated_at_idx" ON "assets"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "upload_sessions_asset_id_key" ON "upload_sessions"("asset_id");

-- CreateIndex
CREATE UNIQUE INDEX "upload_sessions_object_key_key" ON "upload_sessions"("object_key");

-- CreateIndex
CREATE INDEX "upload_sessions_state_expires_at_idx" ON "upload_sessions"("state", "expires_at");

-- CreateIndex
CREATE INDEX "processing_jobs_asset_id_idx" ON "processing_jobs"("asset_id");

-- CreateIndex
CREATE INDEX "processing_jobs_status_updated_at_idx" ON "processing_jobs"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "asset_outputs_object_key_key" ON "asset_outputs"("object_key");

-- CreateIndex
CREATE INDEX "asset_outputs_asset_id_idx" ON "asset_outputs"("asset_id");

-- CreateIndex
CREATE INDEX "outbox_events_status_next_attempt_at_idx" ON "outbox_events"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_asset_id_asset_version_key" ON "outbox_events"("asset_id", "asset_version");

-- CreateIndex
CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records"("expires_at");

-- AddForeignKey
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "processing_jobs" ADD CONSTRAINT "processing_jobs_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_outputs" ADD CONSTRAINT "asset_outputs_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

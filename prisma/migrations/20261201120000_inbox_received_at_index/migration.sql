-- Task 6: the inbox retention purge (INBOX_RETENTION_DAYS) deletes by received_at.

-- CreateIndex
CREATE INDEX "inbox_messages_received_at_idx" ON "inbox_messages"("received_at");

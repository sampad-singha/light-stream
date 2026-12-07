import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../lib/database/prisma.service.js';
import {
  OutboxStore,
  type OutboxEventRecord,
  type OutboxListFilter,
  type OutboxStats,
  type ReplayFilter,
} from '../application/outbox-store.port.js';
import type { OutboxEvent } from '../domain/outbox-event.js';

interface ClaimedRow {
  id: string;
  event_type: string;
  schema_version: number;
  asset_id: string;
  asset_version: number;
  payload: Record<string, unknown>;
  occurred_at: Date;
  correlation_id: string | null;
  trace_parent: string | null;
  trace_state: string | null;
  attempts: number;
  delivery_started_at: Date;
  created_at: Date;
}

/** Clears a claim: the event is free for the next due poll. */
const NO_LEASE = { leasedUntil: null, leaseOwner: null } as const;

@Injectable()
export class PrismaOutboxStore extends OutboxStore {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async claim(input: {
    owner: string;
    limit: number;
    leaseMs: number;
  }): Promise<OutboxEvent[]> {
    // One statement, one short transaction: committed before anything is sent.
    const rows = await this.prisma.$queryRaw<ClaimedRow[]>`
      WITH due AS (
        SELECT id FROM outbox_events
        WHERE status = 'pending'
          AND next_attempt_at <= now()
          AND (leased_until IS NULL OR leased_until <= now())
        ORDER BY created_at, id
        LIMIT ${input.limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE outbox_events AS o
      SET leased_until = now() + ${input.leaseMs}::int * interval '1 millisecond',
          lease_owner = ${input.owner}
      FROM due
      WHERE o.id = due.id
      RETURNING o.id, o.event_type, o.schema_version, o.asset_id, o.asset_version,
        o.payload, o.occurred_at, o.correlation_id, o.trace_parent, o.trace_state, o.attempts,
        o.delivery_started_at, o.created_at`;
    return rows
      .sort(
        (a, b) =>
          a.created_at.getTime() - b.created_at.getTime() ||
          a.id.localeCompare(b.id),
      )
      .map((row) => ({
        id: row.id,
        eventType: row.event_type,
        schemaVersion: row.schema_version,
        assetId: row.asset_id,
        assetVersion: row.asset_version,
        payload: row.payload,
        occurredAt: row.occurred_at,
        correlationId: row.correlation_id,
        traceparent: row.trace_parent,
        tracestate: row.trace_state,
        attempts: row.attempts,
        deliveryStartedAt: row.delivery_started_at,
      }));
  }

  async markSent(input: {
    id: string;
    owner: string;
    attempts: number;
    statusCode?: number;
    at: Date;
  }): Promise<boolean> {
    return this.recordIfLeased(input, {
      status: 'sent',
      sentAt: input.at,
      attempts: input.attempts,
      lastStatusCode: input.statusCode ?? null,
      lastError: null,
      ...NO_LEASE,
    });
  }

  async markRetry(input: {
    id: string;
    owner: string;
    attempts: number;
    statusCode?: number;
    nextAttemptAt: Date;
    error: string;
  }): Promise<boolean> {
    return this.recordIfLeased(input, {
      attempts: input.attempts,
      nextAttemptAt: input.nextAttemptAt,
      lastStatusCode: input.statusCode ?? null,
      lastError: input.error,
      ...NO_LEASE,
    });
  }

  async markDead(input: {
    id: string;
    owner: string;
    attempts: number;
    statusCode?: number;
    at: Date;
    error: string;
  }): Promise<boolean> {
    return this.recordIfLeased(input, {
      status: 'dead',
      deadAt: input.at,
      attempts: input.attempts,
      lastStatusCode: input.statusCode ?? null,
      lastError: input.error,
      ...NO_LEASE,
    });
  }

  async release(input: {
    ids: readonly string[];
    owner: string;
  }): Promise<number> {
    const { count } = await this.prisma.outboxEvent.updateMany({
      where: {
        id: { in: [...input.ids] },
        leaseOwner: input.owner,
        status: 'pending',
      },
      data: NO_LEASE,
    });
    return count;
  }

  async countForReplay(filter: ReplayFilter): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM outbox_events WHERE ${replayWhere(filter)}`;
    return Number(row?.count ?? 0);
  }

  async findStalled(
    dueBefore: Date,
  ): Promise<{ count: number; oldestDueAt: Date | null }> {
    const [row] = await this.prisma.$queryRaw<
      { count: bigint; oldest: Date | null }[]
    >`
      SELECT count(*) AS count, min(next_attempt_at) AS oldest FROM outbox_events
      WHERE status = 'pending' AND next_attempt_at < ${dueBefore}
        AND (leased_until IS NULL OR leased_until <= now())`;
    return { count: Number(row?.count ?? 0), oldestDueAt: row?.oldest ?? null };
  }

  async stats(): Promise<OutboxStats> {
    const [row] = await this.prisma.$queryRaw<
      { pending: bigint; dead: bigint; oldest_due_seconds: number | null }[]
    >`
      SELECT
        count(*) FILTER (WHERE status = 'pending') AS pending,
        count(*) FILTER (WHERE status = 'dead') AS dead,
        EXTRACT(EPOCH FROM now() - min(next_attempt_at)
          FILTER (WHERE status = 'pending' AND next_attempt_at <= now()))::float8
          AS oldest_due_seconds
      FROM outbox_events WHERE status IN ('pending', 'dead')`;
    return {
      pending: Number(row?.pending ?? 0),
      dead: Number(row?.dead ?? 0),
      oldestDueSeconds: Math.max(0, row?.oldest_due_seconds ?? 0),
    };
  }

  async list(filter: OutboxListFilter): Promise<OutboxEventRecord[]> {
    const rows = await this.prisma.outboxEvent.findMany({
      where: {
        ...(filter.status === undefined ? {} : { status: filter.status }),
        ...(filter.eventType === undefined
          ? {}
          : { eventType: filter.eventType }),
        ...(filter.assetId === undefined ? {} : { assetId: filter.assetId }),
        ...(filter.beforeId === undefined
          ? {}
          : { id: { lt: filter.beforeId } }),
      },
      orderBy: { id: 'desc' },
      take: filter.limit,
    });
    return rows.map((row) => ({
      id: row.id,
      eventType: row.eventType,
      assetId: row.assetId,
      assetVersion: row.assetVersion,
      status: row.status,
      attempts: row.attempts,
      occurredAt: row.occurredAt,
      createdAt: row.createdAt,
      deliveryStartedAt: row.deliveryStartedAt,
      nextAttemptAt: row.nextAttemptAt,
      sentAt: row.sentAt,
      deadAt: row.deadAt,
      lastStatusCode: row.lastStatusCode,
      lastError: row.lastError,
      correlationId: row.correlationId,
    }));
  }

  purge(input: {
    status: 'sent' | 'dead';
    before: Date;
    limit: number;
  }): Promise<number> {
    return input.status === 'sent'
      ? this.prisma.$executeRaw`
          DELETE FROM outbox_events WHERE id IN (
            SELECT id FROM outbox_events
            WHERE status = 'sent' AND sent_at < ${input.before}
            ORDER BY sent_at LIMIT ${input.limit})`
      : this.prisma.$executeRaw`
          DELETE FROM outbox_events WHERE id IN (
            SELECT id FROM outbox_events
            WHERE status = 'dead' AND dead_at < ${input.before}
            ORDER BY dead_at LIMIT ${input.limit})`;
  }

  async replay(input: {
    filter: ReplayFilter;
    at: Date;
    limit: number;
  }): Promise<number> {
    // The LIMIT keeps one call within the maximum even if more events died since the count.
    return this.prisma.$executeRaw`
      WITH picked AS (
        SELECT id FROM outbox_events
        WHERE ${replayWhere(input.filter)}
        ORDER BY created_at, id
        LIMIT ${input.limit}
        FOR UPDATE
      )
      UPDATE outbox_events AS o
      SET status = 'pending', attempts = 0,
          next_attempt_at = ${input.at}, delivery_started_at = ${input.at},
          sent_at = NULL, dead_at = NULL, leased_until = NULL, lease_owner = NULL,
          last_status_code = NULL, last_error = NULL
      FROM picked
      WHERE o.id = picked.id`;
  }

  private async recordIfLeased(
    input: { id: string; owner: string },
    data: Prisma.OutboxEventUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await this.prisma.outboxEvent.updateMany({
      where: { id: input.id, leaseOwner: input.owner, status: 'pending' },
      data,
    });
    return count === 1;
  }
}

function replayWhere(filter: ReplayFilter): Prisma.Sql {
  const statuses = filter.statuses.map(
    (status) => Prisma.sql`${status}::outbox_event_status`,
  );
  const conditions = [Prisma.sql`status IN (${Prisma.join(statuses)})`];
  if (filter.assetId !== undefined) {
    conditions.push(Prisma.sql`asset_id = ${filter.assetId}`);
  }
  if (filter.from !== undefined) {
    conditions.push(Prisma.sql`occurred_at >= ${filter.from}`);
  }
  if (filter.to !== undefined) {
    conditions.push(Prisma.sql`occurred_at < ${filter.to}`);
  }
  if (filter.eventType !== undefined) {
    conditions.push(Prisma.sql`event_type = ${filter.eventType}`);
  }
  return Prisma.join(conditions, ' AND ');
}

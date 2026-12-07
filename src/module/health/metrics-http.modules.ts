import { Module } from '@nestjs/common';
import { ApiMetricsServer } from './api-metrics-server.js';
import { MetricsController } from './metrics.controller.js';
import { WorkerGauges } from './worker-gauges.js';

/**
 * `GET /metrics` on the worker's health port, and the worker's own gauges (queues, disk,
 * DLQ). Imported by `WorkerModule` only; needs `Workspaces` and `DeadLetterQueue` (global,
 * worker only).
 */
@Module({ controllers: [MetricsController], providers: [WorkerGauges] })
export class WorkerMetricsModule {}

/**
 * `GET /metrics` on the api's own health port (API_HEALTH_PORT), never on the API port.
 * Imported by `ApiModule` only.
 */
@Module({ providers: [ApiMetricsServer], exports: [ApiMetricsServer] })
export class ApiMetricsModule {}

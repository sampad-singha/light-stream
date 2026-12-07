import { Controller, Get, UseFilters } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { ApiExcludeController } from '@nestjs/swagger';
import { HealthCheck } from '@nestjs/terminus';
import { HealthCheckFilter } from './health-check.filter.js';
import { Readiness } from './readiness.js';

/** Probes for orchestrators and load balancers: public, and not part of Main's contract. */
@Public()
@ApiExcludeController()
@UseFilters(HealthCheckFilter)
@Controller('health')
export class HealthController {
  constructor(private readonly readiness: Readiness) {}

  /** Liveness: the process is up. Never touches dependencies; restarting does not fix a database. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /**
   * Readiness: hard dependencies are reachable. Answers 503 when any check fails. The
   * worker also needs FFmpeg with what encoding uses (ADRs 019, 020).
   */
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.readiness.check();
  }
}

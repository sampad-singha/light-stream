import { Controller, Get, Req, Res } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { MetricsEndpoint } from '../../lib/telemetry/metrics-endpoint.js';

/**
 * `GET /metrics` on the worker's health port (its only HTTP port). The api serves it from
 * `ApiMetricsServer` on API_HEALTH_PORT instead, never on the API port (ADR 026 §1).
 */
@Public()
@ApiExcludeController()
@Controller()
export class MetricsController {
  constructor(private readonly endpoint: MetricsEndpoint) {}

  @Get('metrics')
  metrics(@Req() request: Request, @Res() response: Response): void {
    this.endpoint.handle(request, response);
  }
}

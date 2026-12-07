import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { MetricsEndpoint } from '../../lib/telemetry/metrics-endpoint.js';

/**
 * The api's health port (API_HEALTH_PORT): a plain HTTP server with `GET /metrics` and
 * nothing else, so metrics never share the port Main calls (ADR 026 §1). The port must be
 * reachable only from the monitoring network.
 */
@Injectable()
export class ApiMetricsServer
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ApiMetricsServer.name);
  private server: Server | undefined;

  constructor(
    private readonly endpoint: MetricsEndpoint,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Where it listens (port 0 in tests: the one the system picked). */
  get port(): number | undefined {
    return (this.server?.address() as AddressInfo | null)?.port;
  }

  async onApplicationBootstrap(): Promise<void> {
    const server = createServer((request, response) => {
      const path = (request.url ?? '').split('?')[0];
      if (request.method === 'GET' && path === '/metrics') {
        this.endpoint.handle(request, response);
        return;
      }
      response
        .writeHead(404, { 'content-type': 'text/plain' })
        .end('Not found\n');
    });
    server.listen(
      this.config.get('API_HEALTH_PORT', { infer: true }),
      this.config.get('HOST', { infer: true }),
    );
    await once(server, 'listening');
    this.server = server;
    this.logger.log(`api metrics on port ${this.port} (/metrics)`);
  }

  async onApplicationShutdown(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

import {
  Logger,
  type INestApplication,
  type LogLevel,
  type Type,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ContextAwareLogger } from '../common/logging/context-aware-logger.js';
import type { Env } from '../config/env.schema.js';

export type RuntimeName = 'api' | 'worker';

const LEVELS: Record<Env['LOG_LEVEL'], LogLevel[]> = {
  debug: ['debug', 'log', 'warn', 'error', 'fatal'],
  log: ['log', 'warn', 'error', 'fatal'],
  warn: ['warn', 'error', 'fatal'],
  error: ['error', 'fatal'],
};

export function createLogger(
  config: ConfigService<Env, true>,
  name: RuntimeName,
): ContextAwareLogger {
  return new ContextAwareLogger({
    json: config.get('LOG_FORMAT', { infer: true }) === 'json',
    logLevels: LEVELS[config.get('LOG_LEVEL', { infer: true })],
    prefix: name,
  });
}

/** Boots one runtime: validated config, structured logs, graceful shutdown, then listen. */
export async function startRuntime(
  rootModule: Type,
  name: RuntimeName,
  portKey: 'API_PORT' | 'WORKER_HEALTH_PORT',
  /** Runtime-specific HTTP setup (prefix, versioning…), applied before listening. */
  configure?: (app: INestApplication) => void,
): Promise<void> {
  // Buffer logs until the configured logger exists, so startup lines use the same format.
  const app = await NestFactory.create<NestExpressApplication>(rootModule, {
    bufferLogs: true,
  });
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  app.useLogger(createLogger(config, name));
  app.enableShutdownHooks();
  configure?.(app);

  const server = app.getHttpServer();
  server.keepAliveTimeout = 65_000; // above common load-balancer idle timeouts (AWS ALB: 60 s)
  server.headersTimeout = 66_000; // must stay above keepAliveTimeout

  const host = config.get('HOST', { infer: true });
  const port = config.get(portKey, { infer: true });
  await app.listen(port, host);
  Logger.log(`${name} listening on http://${host}:${port}`, 'Bootstrap');
}

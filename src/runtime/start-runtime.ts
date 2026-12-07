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
import { secretValuesFromEnv } from '../common/logging/redact.js';
import { envShape, type Env } from '../config/env.schema.js';
import { serviceIdentity } from '../lib/telemetry/telemetry-settings.js';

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
  const get = <K extends keyof Env>(key: K): Env[K] =>
    config.get(key, { infer: true });
  // Every configured value, for masking the secret ones wherever they appear in a log line.
  const values = Object.fromEntries(
    Object.keys(envShape.shape).map((key) => [key, get(key as keyof Env)]),
  );
  return new ContextAwareLogger({
    json: get('LOG_FORMAT') === 'json',
    logLevels: LEVELS[get('LOG_LEVEL')],
    prefix: name,
    service: serviceIdentity(
      {
        SERVICE_VERSION: get('SERVICE_VERSION'),
        DEPLOYMENT_ENVIRONMENT: get('DEPLOYMENT_ENVIRONMENT'),
        NODE_ENV: get('NODE_ENV'),
      },
      name,
    ),
    secretValues: secretValuesFromEnv(values),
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

import { ConsoleLogger, type LogLevel } from '@nestjs/common';
import { RequestContext } from '../request-context/request-context.js';

interface JsonLogOptions {
  context: string;
  logLevel: LogLevel;
  writeStreamType?: 'stdout' | 'stderr';
  errorStack?: unknown;
  params?: Record<string, any>;
  error?: Error;
}

/**
 * `ConsoleLogger` that stamps the current request's `correlationId` on every JSON log line.
 * Task 15 extends the same hook with `assetId` and `jobId`.
 */
export class ContextAwareLogger extends ConsoleLogger {
  protected override getJsonLogObject(
    message: unknown,
    options: JsonLogOptions,
  ) {
    const logObject = super.getJsonLogObject(message, options);
    const correlationId = RequestContext.correlationId();
    return correlationId ? { ...logObject, correlationId } : logObject;
  }
}

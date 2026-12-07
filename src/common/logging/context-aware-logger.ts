import {
  ConsoleLogger,
  type ConsoleLoggerOptions,
  type LogLevel,
} from '@nestjs/common';
import { RequestContext } from '../request-context/request-context.js';
import { ActiveTrace } from '../telemetry/active-trace.js';
import {
  createRedactor,
  SECRET_PROPERTY_NAMES,
  type Redactor,
} from './redact.js';

interface JsonLogOptions {
  context: string;
  logLevel: LogLevel;
  writeStreamType?: 'stdout' | 'stderr';
  errorStack?: unknown;
  params?: Record<string, any>;
  error?: Error;
}

/** Who is logging: the same values as the telemetry resource (ADR 026 §3). */
export interface ServiceIdentity {
  /** `service.name`: `streaming-api` or `streaming-worker`. */
  readonly name: string;
  readonly version: string;
  /** `deployment.environment`: development, staging, production… */
  readonly environment: string;
}

export interface ContextAwareLoggerOptions extends ConsoleLoggerOptions {
  service?: ServiceIdentity;
  /** Configured secret values, masked wherever they appear. */
  secretValues?: readonly string[];
}

/**
 * `ConsoleLogger` for both runtimes (ADR 026 §3). In JSON, every line carries the service
 * (`service.name`, `service.version`, `deployment.environment`), the current trace
 * (`trace_id`, `span_id`) and what the request context knows (`correlationId`, `assetId`,
 * `jobId`). Every line, in both formats, is redacted: secret property names by Nest's own
 * `redact` option, secrets inside strings by pattern and by value (`redact.ts`).
 */
export class ContextAwareLogger extends ConsoleLogger {
  private readonly scrubber: Redactor;
  private readonly service: ServiceIdentity | undefined;

  constructor(options: ContextAwareLoggerOptions = {}) {
    const { service, secretValues, ...consoleOptions } = options;
    super({ redact: SECRET_PROPERTY_NAMES, ...consoleOptions });
    this.scrubber = createRedactor(secretValues);
    this.service = service;
  }

  protected override getJsonLogObject(
    message: unknown,
    options: JsonLogOptions,
  ) {
    const logObject: Record<string, unknown> = {
      ...super.getJsonLogObject(message, options),
    };
    if (this.service) {
      logObject['service.name'] = this.service.name;
      logObject['service.version'] = this.service.version;
      logObject['deployment.environment'] = this.service.environment;
    }
    const trace = ActiveTrace.ids();
    if (trace) {
      logObject.trace_id = trace.traceId;
      logObject.span_id = trace.spanId;
    }
    const context = RequestContext.current();
    if (context?.correlationId) logObject.correlationId = context.correlationId;
    if (context?.assetId) logObject.assetId = context.assetId;
    if (context?.jobId) logObject.jobId = context.jobId;
    return this.scrubber.deep(logObject) as ReturnType<
      ConsoleLogger['getJsonLogObject']
    >;
  }

  protected override formatMessage(
    logLevel: LogLevel,
    message: unknown,
    pidMessage: string,
    formattedLogLevel: string,
    contextMessage: string,
    timestampDiff: string,
    params?: Record<string, any>,
  ): string {
    return this.scrubber.text(
      super.formatMessage(
        logLevel,
        message,
        pidMessage,
        formattedLogLevel,
        contextMessage,
        timestampDiff,
        params,
      ),
    );
  }

  protected override printStackTrace(stack: string): void {
    // Nest calls it with whatever was passed as the trace, `undefined` included.
    super.printStackTrace(
      typeof stack === 'string' ? this.scrubber.text(stack) : stack,
    );
  }
}

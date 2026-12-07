/** The ids of the span the current code runs in, as lowercase hex (W3C). */
export interface TraceIds {
  traceId: string;
  spanId: string;
}

type TraceIdsSource = () => TraceIds | undefined;

let source: TraceIdsSource = () => undefined;

/**
 * Where the logger reads the current trace from. A plain module hook, not a provider: the
 * logger exists before the DI container. The tracing adapter registers itself at startup.
 */
export const ActiveTrace = {
  register(next: TraceIdsSource): void {
    source = next;
  },

  /** `undefined` outside a span. */
  ids(): TraceIds | undefined {
    return source();
  },
} as const;

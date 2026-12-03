import type { ProcessingPipeline } from '../../domain/processing-job.js';

/** One attempt of a pipeline on one asset. */
export interface PipelineRun {
  jobId: string;
  assetId: string;
  pipeline: ProcessingPipeline;
  /** 1-based. */
  attempt: number;
  maxAttempts: number;
  /**
   * Aborted on timeout or shutdown. The handler must stop its work when it fires: pass it to
   * child processes (`spawn(..., { signal })`), streams and requests.
   */
  signal: AbortSignal;
}

/**
 * Does the pipeline's work for one asset (Task 8 on). The runner has already moved the asset
 * to `processing`; the handler moves it to `ready`, with its outputs and metadata, in one
 * transaction. Throwing fails the attempt: a `DomainError`'s code becomes the errorCode.
 *
 * Returning `handed_off` means the work goes on in other queue jobs (a video's renditions,
 * ADR 020): the processing job stays `running` until those finish it.
 */
export type PipelineHandler = (
  run: PipelineRun,
) => Promise<PipelineOutcome | void>;

export type PipelineOutcome = 'done' | 'handed_off';

/** Port: the handler for each pipeline, when there is one. */
export abstract class PipelineHandlers {
  abstract get(pipeline: ProcessingPipeline): PipelineHandler | undefined;
}

/**
 * Handlers registered by the pipeline modules. Until Task 8 nothing registers one, so no
 * queue is consumed and jobs wait in their queues. Tests register their own.
 */
export class PipelineHandlerRegistry extends PipelineHandlers {
  private readonly handlers = new Map<ProcessingPipeline, PipelineHandler>();

  register(pipeline: ProcessingPipeline, handler: PipelineHandler): this {
    if (this.handlers.has(pipeline)) {
      throw new Error(
        `A handler for the ${pipeline} pipeline is already registered`,
      );
    }
    this.handlers.set(pipeline, handler);
    return this;
  }

  get(pipeline: ProcessingPipeline): PipelineHandler | undefined {
    return this.handlers.get(pipeline);
  }
}

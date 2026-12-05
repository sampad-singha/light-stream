import type { Asset } from '../../domain/asset.js';
import type { UploadSession } from '../../domain/upload-session.js';
import type { PipelineRun } from './pipeline-handlers.js';

/** Step names, as checkpointed on the `ProcessingJob`. Never rename one that has shipped. */
export const STEPS = {
  validation: 'validation',
  metadataExtraction: 'metadata_extraction',
  contentScan: 'content_scan',
  imageVariants: 'image_variants',
  /** Video: plans the renditions and audio, and hands them to child jobs (ADR 020). */
  transcoding: 'transcoding',
  /** Video, in the finalize job: the renditions' facts, once all are done. */
  renditionsRecorded: 'renditions_recorded',
  /** Video, in the finalize job: the master playlist and the playable outputs (ADR 021). */
  masterPlaylist: 'master_playlist',
  poster: 'poster',
  /** The thumbnail sheets and their WebVTT index. */
  thumbnails: 'thumbnails',
  publishing: 'publishing',
  finalizing: 'finalizing',
} as const;

export interface StepContext {
  run: PipelineRun;
  /** As loaded right before the step. Results go through the commit, never by saving this. */
  asset: Asset;
  /** The upload: the declared type, the verified size and the file name. */
  session: UploadSession;
}

/**
 * The step's database changes. The runner calls it inside the transaction that records the
 * step's checkpoint, with the asset freshly loaded there, and saves the asset afterwards:
 * a step's results and its checkpoint commit together, or not at all.
 */
export type StepCommit = (asset: Asset) => Promise<void> | void;

/**
 * One checkpointed step of a pipeline (plan Task 8). `run` does the work outside the
 * database (storage, tools) and may be repeated: a crash before its commit runs it again,
 * so whatever it writes to storage must be safe to write twice.
 */
export interface PipelineStep {
  readonly name: string;
  run(context: StepContext): Promise<StepCommit | void>;
}

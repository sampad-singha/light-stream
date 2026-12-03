/**
 * A worker process for the "killed worker" tests (job-queue, pipelines, video), started with
 * `spawnWorkerProcess` after `compileWorkerProcess`. The real `WorkerModule`, consuming; the
 * test kills it mid-job. `WORKER_PROCESS_MODE`:
 * - `hang`: every pipeline's handler prints `RUNNING <jobId>` and never finishes;
 * - `hang-on-publish`: the real pipelines run, but storage copies (the publishing step)
 *   print `PUBLISHING <key>` and never finish;
 * - `hang-on-rendition`: the real pipelines run, video included, but encoding the rendition
 *   named in `WORKER_HANG_RENDITION` prints `HANG <name>` and never finishes.
 * Prints READY once consuming.
 */
import { Test } from '@nestjs/testing';
import { TranscoderPort } from '../../src/common/media/transcoder.port.js';
import { StoragePort } from '../../src/common/storage/storage.port.js';
import {
  PipelineHandlerRegistry,
  PipelineHandlers,
} from '../../src/module/asset/application/processing/pipeline-handlers.js';
import { ProcessingPipelines } from '../../src/module/asset/application/processing/processing-pipelines.js';
import { WorkerModule } from '../../src/runtime/worker.module.js';

const mode = process.env.WORKER_PROCESS_MODE ?? 'hang';
const forever = () => new Promise<never>(() => undefined);

let builder = Test.createTestingModule({ imports: [WorkerModule] }).setLogger({
  log: () => undefined,
  warn: () => undefined,
  error: (message: unknown) => process.stderr.write(`${String(message)}\n`),
});
if (mode === 'hang') {
  const registry = new PipelineHandlerRegistry();
  for (const pipeline of ['video', 'document', 'image', 'file'] as const) {
    registry.register(pipeline, (run) => {
      process.stdout.write(`RUNNING ${run.jobId}\n`);
      return forever();
    });
  }
  builder = builder.overrideProvider(PipelineHandlers).useValue(registry);
}
if (mode === 'hang-on-rendition') {
  // Production pipelines plus video, which production registers only once it can finish.
  builder = builder.overrideProvider(PipelineHandlers).useFactory({
    inject: [ProcessingPipelines],
    factory: (pipelines: ProcessingPipelines) =>
      pipelines.registry().register('video', pipelines.handler('video')),
  });
}

const moduleRef = await builder.compile();
if (mode === 'hang-on-publish') {
  const storage = moduleRef.get(StoragePort);
  storage.copyObject = (input) => {
    process.stdout.write(`PUBLISHING ${input.to.key}\n`);
    return forever();
  };
}
if (mode === 'hang-on-rendition') {
  const hang = process.env.WORKER_HANG_RENDITION ?? '480p';
  const transcoder = moduleRef.get(TranscoderPort);
  const encodeVideo = transcoder.encodeVideo.bind(transcoder);
  transcoder.encodeVideo = (run) => {
    // The workspace is named after the task: `job_…-480p`.
    if (!run.output.includes(`-${hang}`)) return encodeVideo(run);
    process.stdout.write(`HANG ${hang}\n`);
    return forever();
  };
}
await moduleRef.init();
process.stdout.write('READY\n');

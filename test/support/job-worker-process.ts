/**
 * A worker process for the "killed worker" tests (job-queue and pipelines), started with
 * `spawnWorkerProcess` after `compileWorkerProcess`. The real `WorkerModule`, consuming; the
 * test kills it mid-job. `WORKER_PROCESS_MODE`:
 * - `hang`: every pipeline's handler prints `RUNNING <jobId>` and never finishes;
 * - `hang-on-publish`: the real pipelines run, but storage copies (the publishing step)
 *   print `PUBLISHING <key>` and never finish.
 * Prints READY once consuming.
 */
import { Test } from '@nestjs/testing';
import { StoragePort } from '../../src/common/storage/storage.port.js';
import {
  PipelineHandlerRegistry,
  PipelineHandlers,
} from '../../src/module/asset/application/processing/pipeline-handlers.js';
import { WorkerModule } from '../../src/runtime/worker.module.js';

const mode = process.env.WORKER_PROCESS_MODE ?? 'hang';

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
      return new Promise<never>(() => undefined);
    });
  }
  builder = builder.overrideProvider(PipelineHandlers).useValue(registry);
}

const moduleRef = await builder.compile();
if (mode === 'hang-on-publish') {
  const storage = moduleRef.get(StoragePort);
  storage.copyObject = (input) => {
    process.stdout.write(`PUBLISHING ${input.to.key}\n`);
    return new Promise<never>(() => undefined);
  };
}
await moduleRef.init();
process.stdout.write('READY\n');

import { startRuntime } from './runtime/start-runtime.js';
import { WorkerModule } from './runtime/worker.module.js';

await startRuntime(WorkerModule, 'worker', 'WORKER_HEALTH_PORT');

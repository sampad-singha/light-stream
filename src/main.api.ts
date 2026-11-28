import { ApiModule } from './runtime/api.module.js';
import { startRuntime } from './runtime/start-runtime.js';

await startRuntime(ApiModule, 'api', 'API_PORT');

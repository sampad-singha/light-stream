import { ApiModule } from './runtime/api.module.js';
import { configureApiApp } from './runtime/configure-api-app.js';
import { startRuntime } from './runtime/start-runtime.js';

await startRuntime(ApiModule, 'api', 'API_PORT', configureApiApp);

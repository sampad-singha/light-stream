import type { Env as WorkerEnv } from '../src/config.js';

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }
}

import {
  readEdgeConfig,
  type EdgeConfig,
  type EdgeVars,
} from '../../shared/src/config.js';

/** The Worker's bindings, vars and secrets (wrangler.jsonc; docs/delivery.md). */
export interface Env extends EdgeVars {
  /** The outputs bucket, private: read only through this binding. */
  OUTPUTS: R2Bucket;
  /** Blocked assets (`asset:{assetId}`), written by Streaming. */
  DENY_LIST: KVNamespace;
  /** Secret: JSON map of key id → secret, the current key and the previous one. */
  DELIVERY_KEYS: string;
}

export type Config = EdgeConfig;

/** Reads and checks the configuration; throws (500, fail closed) when it is unusable. */
export function readConfig(env: Env): Config {
  return readEdgeConfig(env);
}

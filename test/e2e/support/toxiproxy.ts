import { e2eSettings } from './e2e-env.js';

/**
 * Toxiproxy's HTTP API (github.com/Shopify/toxiproxy): the proxy `minio` sits between the
 * worker and MinIO (docker-compose.e2e.yml). `limit_data` closes the connection after the
 * given number of bytes: downstream bytes are MinIO → worker (a download), upstream bytes
 * worker → MinIO (an upload).
 */
export interface Toxic {
  name: string;
  type: 'limit_data' | 'reset_peer' | 'timeout' | 'latency';
  stream: 'upstream' | 'downstream';
  toxicity?: number;
  attributes: Record<string, number>;
}

const PROXY = 'minio';

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${e2eSettings().toxiproxyUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(
      `Toxiproxy ${method} ${path}: ${response.status} ${await response.text()}`,
    );
  }
  return response;
}

export async function addToxic(toxic: Toxic): Promise<void> {
  await call('POST', `/proxies/${PROXY}/toxics`, { toxicity: 1, ...toxic });
}

export async function removeToxic(name: string): Promise<void> {
  await call('DELETE', `/proxies/${PROXY}/toxics/${name}`);
}

/** Removes every toxic and re-enables every proxy. */
export async function resetToxics(): Promise<void> {
  await call('POST', '/reset');
}

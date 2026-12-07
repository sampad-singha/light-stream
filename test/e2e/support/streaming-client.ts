import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { serviceClaims, signToken } from '../../../scripts/service-auth/jwt.js';
import { TEST_CURRENT_KID } from '../../support/service-auth-env.js';
import type { E2ESettings } from './e2e-env.js';

export type AssetType = 'video' | 'document' | 'image' | 'file';
export type AssetStatus =
  | 'uploading'
  | 'uploaded'
  | 'queued'
  | 'processing'
  | 'ready'
  | 'failed'
  | 'expired'
  | 'deleting'
  | 'deleted';

export interface AssetView {
  assetId: string;
  type: AssetType;
  status: AssetStatus;
  version: number;
  errorCode: string | null;
  detectedContentType: string | null;
  profileVersion: number | null;
  metadata: Record<string, unknown> | null;
  outputs: { kind: string; profileVersion: number | null }[];
}

export interface ApiResponse<T> {
  status: number;
  body: T;
  headers: Headers;
  /** The raw body, for scanning (security checks). */
  text: string;
}

export interface RecordedResponse {
  method: string;
  path: string;
  status: number;
  headers: string;
  text: string;
}

export interface UploadInput {
  type: AssetType;
  fileName: string;
  contentType: string;
  bytes: Buffer;
}

export interface CreatedUpload {
  assetId: string;
  uploadId: string;
  expiresAt: string;
  upload:
    | {
        mode: 'single';
        method: 'PUT';
        url: string;
        headers: Record<string, string>;
        expiresAt: string;
      }
    | { mode: 'multipart'; partSizeBytes: number; partCount: number };
}

/**
 * Streaming's internal API as Main calls it (service tokens signed with the run's key), plus
 * the browser's part of an upload: PUTs straight to the presigned storage URLs.
 */
export class StreamingClient {
  /** Every response this client received, for the security scan (security.e2e-spec.ts). */
  readonly log: RecordedResponse[] = [];
  /** Assets created through this client. */
  readonly created: string[] = [];
  private tokens = new Map<string, { token: string; until: number }>();

  constructor(
    private readonly settings: E2ESettings,
    /**
     * Where to connect for presigned URLs, when their host isn't reachable from here (the
     * load stack signs for host.docker.internal, which the Windows host can't always reach).
     */
    private readonly options: { storageConnect?: string } = {},
  ) {}

  /** A service token as Main signs it (5 min), reused for 4. */
  token(scope = 'streaming:internal'): string {
    const cached = this.tokens.get(scope);
    if (cached && cached.until > Date.now()) return cached.token;
    const key = process.env.TEST_SERVICE_AUTH_CURRENT_PRIVATE_KEY;
    if (!key) throw new Error('The run has no service-auth key');
    const token = signToken({
      key,
      kid: TEST_CURRENT_KID,
      claims: serviceClaims({ scope }),
    });
    this.tokens.set(scope, { token, until: Date.now() + 4 * 60_000 });
    return token;
  }

  async call<T = Record<string, unknown>>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      scope?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.scope !== null) {
      headers.authorization = `Bearer ${this.token(options.scope)}`;
    }
    if (options.body !== undefined)
      headers['content-type'] = 'application/json';
    const response = await fetch(`${this.settings.apiUrl}${path}`, {
      method,
      headers,
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    this.log.push({
      method,
      path,
      status: response.status,
      headers: [...response.headers].map(([k, v]) => `${k}: ${v}`).join('\n'),
      text,
    });
    let body: unknown = undefined;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    return {
      status: response.status,
      body: body as T,
      headers: response.headers,
      text,
    };
  }

  /** `call`, failing on any status but the expected one. */
  async expect<T = Record<string, unknown>>(
    status: number,
    method: string,
    path: string,
    options: Parameters<StreamingClient['call']>[2] = {},
  ): Promise<T> {
    const response = await this.call<T>(method, path, options);
    if (response.status !== status) {
      throw new Error(
        `${method} ${path}: expected ${status}, got ${response.status} ${response.text}`,
      );
    }
    return response.body;
  }

  async createUpload(
    input: Omit<UploadInput, 'bytes'> & { sizeBytes: number },
  ): Promise<CreatedUpload> {
    const created = await this.expect<CreatedUpload>(201, 'POST', '/uploads', {
      body: {
        assetType: input.type,
        fileName: input.fileName,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
      },
      headers: { 'idempotency-key': randomUUID() },
    });
    this.created.push(created.assetId);
    return created;
  }

  /** Deletes every asset this client created (the R2 check leaves nothing behind). */
  async deleteCreated(timeoutMs = 3 * 60_000): Promise<void> {
    for (const assetId of this.created) {
      await this.call('DELETE', `/assets/${assetId}?force=true`, {
        scope: 'streaming:internal streaming:admin',
      });
    }
    for (const assetId of this.created) {
      await this.waitForStatus(assetId, ['deleted', 'expired'], timeoutMs);
    }
  }

  /** The browser's PUTs: the whole file, or every part. */
  async putBytes(created: CreatedUpload, bytes: Buffer): Promise<void> {
    if (created.upload.mode === 'single') {
      await presignedPut(created.upload.url, bytes, created.upload.headers, {
        connect: this.options.storageConnect,
      });
      return;
    }
    const { partSizeBytes, partCount } = created.upload;
    for (let first = 1; first <= partCount; first += 20) {
      const numbers = Array.from(
        { length: Math.min(20, partCount - first + 1) },
        (_, i) => first + i,
      );
      const { parts } = await this.expect<{
        parts: { partNumber: number; url: string }[];
      }>(200, 'POST', `/uploads/${created.uploadId}/parts`, {
        body: { partNumbers: numbers },
      });
      for (const part of parts) {
        const start = (part.partNumber - 1) * partSizeBytes;
        await presignedPut(
          part.url,
          bytes.subarray(start, start + partSizeBytes),
          {},
          { connect: this.options.storageConnect },
        );
      }
    }
  }

  complete(uploadId: string) {
    return this.expect<{ assetId: string; status: AssetStatus }>(
      200,
      'POST',
      `/uploads/${uploadId}/complete`,
    );
  }

  /** Create → PUT → complete, as Main and the browser do it. */
  async upload(input: UploadInput): Promise<CreatedUpload> {
    const created = await this.createUpload({
      ...input,
      sizeBytes: input.bytes.length,
    });
    await this.putBytes(created, input.bytes);
    await this.complete(created.uploadId);
    return created;
  }

  asset(assetId: string) {
    return this.expect<AssetView>(200, 'GET', `/assets/${assetId}`);
  }

  /** Polls the asset until its status is one of `statuses`. */
  async waitForStatus(
    assetId: string,
    statuses: AssetStatus[],
    timeoutMs = 120_000,
  ): Promise<AssetView> {
    const deadline = Date.now() + timeoutMs;
    let last: AssetView | undefined;
    for (;;) {
      const response = await this.call<AssetView>(
        'GET',
        `/assets/${assetId}`,
      ).catch(() => undefined);
      if (response?.status === 200) {
        last = response.body;
        if (statuses.includes(last.status)) return last;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `${assetId} did not reach ${statuses.join('/')} in ${timeoutMs} ms; last: ${JSON.stringify(last)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  playbackSession(assetId: string, sessionId?: string) {
    return this.expect<{
      url: string;
      baseUrl: string;
      profileVersion: number;
      expiresAt: string;
    }>(200, 'POST', '/playback-sessions', {
      body: { assetId, ...(sessionId ? { sessionId } : {}) },
    });
  }

  viewSession(assetId: string) {
    return this.expect<{
      url: string;
      baseUrl: string;
      variants: { name: string; width: number; url: string }[];
      expiresAt: string;
    }>(200, 'POST', '/view-sessions', { body: { assetId } });
  }

  downloadSession(assetId: string, fileName?: string) {
    return this.expect<{ url: string; fileName: string; expiresAt: string }>(
      200,
      'POST',
      '/download-sessions',
      { body: { assetId, ...(fileName ? { fileName } : {}) } },
    );
  }

  /** The admin history (ADR 026): processing jobs with their steps, and the events. */
  history(assetId: string) {
    return this.expect<AssetHistory>(
      200,
      'GET',
      `/admin/assets/${assetId}/history`,
      { scope: 'streaming:admin' },
    );
  }
}

export interface HistoryTask {
  taskId: string;
  kind: 'rendition' | 'audio';
  name: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  progress: number;
  errorCode: string | null;
  waitingForDiskSince: string | null;
}

export interface HistoryJob {
  jobId: string;
  pipeline: AssetType;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  progress: number;
  errorCode: string | null;
  recoveryCount: number;
  steps: { step: string; startedAt: string | null; completedAt: string }[];
  tasks: HistoryTask[];
}

export interface HistoryEvent {
  eventId: string;
  eventType: string;
  status: 'pending' | 'sent' | 'dead';
  attempts: number;
  lastStatusCode: number | null;
}

/** GET /admin/assets/{id}/history (docs/observability.md). */
export interface AssetHistory {
  asset: { assetId: string; status: AssetStatus; errorCode: string | null };
  /** Newest first. */
  jobs: HistoryJob[];
  events: HistoryEvent[];
  eventCount: number;
}

/**
 * The browser's PUT to a presigned URL. With `connect` (host:port), the request goes there
 * with the URL's own Host header, which the signature covers (fetch can't set Host).
 */
export async function presignedPut(
  url: string,
  bytes: Buffer,
  headers: Record<string, string> = {},
  options: { connect?: string } = {},
): Promise<void> {
  if (!options.connect) {
    const response = await fetch(url, {
      method: 'PUT',
      headers,
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(
        `PUT to storage: ${response.status} ${await response.text()}`,
      );
    }
    return;
  }
  const target = new URL(url);
  const [host, port] = options.connect.split(':');
  const { status, body } = await new Promise<{ status: number; body: string }>(
    (resolve, reject) => {
      const req = httpRequest(
        {
          host,
          port: Number(port),
          method: 'PUT',
          path: `${target.pathname}${target.search}`,
          headers: {
            ...headers,
            host: target.host,
            'content-length': String(bytes.length),
          },
          timeout: 120_000,
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: text }),
          );
        },
      );
      req.on('timeout', () =>
        req.destroy(new Error('PUT to storage timed out')),
      );
      req.on('error', reject);
      req.end(bytes);
    },
  );
  if (status < 200 || status >= 300) {
    throw new Error(`PUT to storage: ${status} ${body}`);
  }
}

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EdgeDenyList } from '../../common/edge/edge-deny-list.port.js';
import type { Env } from '../../config/env.schema.js';

/** The key the edge Worker reads (edge/cloudflare-worker/src/deny-list.ts). */
export const denyListKey = (assetId: string) => `asset:${assetId}`;

/** KV's shortest expiration. */
const MIN_TTL_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Writes blocks to the Workers KV namespace the edge Worker reads, through Cloudflare's REST
 * API (`PUT …/storage/kv/namespaces/{id}/values/{key}?expiration_ttl=…`). The entry expires
 * by itself.
 */
@Injectable()
export class CloudflareKvEdgeDenyList extends EdgeDenyList {
  readonly name = 'cloudflare-kv';
  readonly enabled = true;

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  async block(input: {
    assetId: string;
    ttlMs: number;
    reason?: string;
    blockedBy: string;
    at: Date;
  }): Promise<void> {
    const get = <K extends keyof Env>(key: K) =>
      this.config.get(key, { infer: true });
    const base = get('CLOUDFLARE_API_BASE_URL').replace(/\/+$/, '');
    const account = encodeURIComponent(get('CLOUDFLARE_ACCOUNT_ID') ?? '');
    const namespace = encodeURIComponent(
      get('CLOUDFLARE_KV_NAMESPACE_ID') ?? '',
    );
    const ttl = Math.max(MIN_TTL_SECONDS, Math.ceil(input.ttlMs / 1000));
    const url = `${base}/accounts/${account}/storage/kv/namespaces/${namespace}/values/${encodeURIComponent(denyListKey(input.assetId))}?expiration_ttl=${ttl}`;

    const form = new FormData();
    form.append(
      'value',
      JSON.stringify({
        blockedAt: input.at.toISOString(),
        blockedBy: input.blockedBy,
        ...(input.reason ? { reason: input.reason } : {}),
      }),
    );
    form.append('metadata', '{}');

    const response = await fetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${get('CLOUDFLARE_KV_API_TOKEN')}` },
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      errors?: { message?: string }[];
    } | null;
    if (!response.ok || body?.success !== true) {
      const why = body?.errors?.map((e) => e.message).join('; ');
      throw new Error(
        `Writing the deny-list entry for ${input.assetId} failed: HTTP ${response.status}${why ? ` (${why})` : ''}`,
      );
    }
  }
}

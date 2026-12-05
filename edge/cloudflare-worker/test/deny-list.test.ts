import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { DenyList, denyListKey } from '../src/deny-list.js';

const ASSET = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0D1';

describe('DenyList', () => {
  it('remembers an answer for its cache time, then reads KV again', async () => {
    const list = new DenyList(env.DENY_LIST, 60);
    const t0 = 1_000_000;

    expect(await list.isBlocked(ASSET, t0)).toBe(false);
    await env.DENY_LIST.put(denyListKey(ASSET), '{}');
    // Within 60 s this instance still answers from memory …
    expect(await list.isBlocked(ASSET, t0 + 59_000)).toBe(false);
    // … then sees the block.
    expect(await list.isBlocked(ASSET, t0 + 60_001)).toBe(true);
  });

  it('serves when KV cannot be read (a KV outage must not stop playback)', async () => {
    const broken = {
      get: vi.fn().mockRejectedValue(new Error('KV down')),
    } as unknown as KVNamespace;
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    expect(await new DenyList(broken, 0).isBlocked(ASSET, 0)).toBe(false);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

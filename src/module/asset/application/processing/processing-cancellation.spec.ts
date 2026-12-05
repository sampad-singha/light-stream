import { Logger } from '@nestjs/common';
import type { AssetStatus } from '../../domain/asset-status.js';
import { AssetDeletedError } from '../../domain/errors.js';
import type { AssetRepository } from '../ports/asset.repository.js';
import type { PipelineSettings } from './pipeline-settings.js';
import { ProcessingCancellation } from './processing-cancellation.js';

function setup(statuses: (AssetStatus | null | Error)[]) {
  const findStatus = vi.fn(() => {
    const next = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  const cancellation = new ProcessingCancellation(
    { findStatus } as unknown as AssetRepository,
    { cancelCheckIntervalMs: 100 } as PipelineSettings,
  );
  return { cancellation, findStatus };
}

describe('ProcessingCancellation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('aborts when the asset is being deleted, with AssetDeletedError as the reason', async () => {
    const { cancellation } = setup(['processing', 'processing', 'deleting']);
    const watch = cancellation.watch('ast_1', new AbortController().signal);

    await vi.advanceTimersByTimeAsync(250);
    expect(watch.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);

    expect(watch.signal.aborted).toBe(true);
    expect(watch.deleted).toBe(true);
    expect(watch.signal.reason).toBeInstanceOf(AssetDeletedError);
  });

  it('aborts when the asset is gone', async () => {
    const { cancellation } = setup([null]);
    const watch = cancellation.watch('ast_1', new AbortController().signal);

    await vi.advanceTimersByTimeAsync(100);

    expect(watch.deleted).toBe(true);
  });

  it('follows the job’s own signal (timeout, shutdown), which is not a deletion', () => {
    const { cancellation } = setup(['processing']);
    const parent = new AbortController();
    const watch = cancellation.watch('ast_1', parent.signal);

    parent.abort(new Error('timeout'));

    expect(watch.signal.aborted).toBe(true);
    expect(watch.deleted).toBe(false);
    const error = new Error('ffmpeg killed');
    expect(watch.translate(error)).toBe(error);
  });

  it('turns any error into ASSET_DELETED once the deletion stopped the work', async () => {
    const { cancellation } = setup(['deleting']);
    const watch = cancellation.watch('ast_1', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(100);

    const translated = watch.translate(new Error('AbortError'));

    expect(translated).toBeInstanceOf(AssetDeletedError);
    expect((translated as AssetDeletedError).permanent).toBe(true);
  });

  it('keeps going when a status read fails, and stops polling once stopped', async () => {
    const { cancellation, findStatus } = setup([
      new Error('db blip'),
      'processing',
    ]);
    const watch = cancellation.watch('ast_1', new AbortController().signal);

    await vi.advanceTimersByTimeAsync(200);
    expect(watch.signal.aborted).toBe(false);
    watch.stop();
    const calls = findStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);

    expect(findStatus.mock.calls.length).toBe(calls);
  });
});

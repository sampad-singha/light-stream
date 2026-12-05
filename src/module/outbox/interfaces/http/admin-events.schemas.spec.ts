import { replayEventsRequestSchema } from './admin-events.schemas.js';

const assetId = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';
const range = {
  from: '2026-12-01T00:00:00Z',
  to: '2026-12-02T00:00:00Z',
};

describe('replayEventsRequestSchema', () => {
  it('defaults to dead events and a real run', () => {
    expect(replayEventsRequestSchema.parse({ assetId })).toEqual({
      assetId,
      status: 'dead',
      dryRun: false,
    });
  });

  it.each([
    [{ assetId }],
    [range],
    [{ assetId, ...range, eventType: 'asset.processing.failed' }],
    [{ ...range, status: 'any', dryRun: true }],
  ])('accepts %j', (body) => {
    expect(replayEventsRequestSchema.safeParse(body).success).toBe(true);
  });

  it.each([
    ['no filter', {}],
    ['only from', { from: range.from }],
    ['only to', { to: range.to }],
    ['to before from', { from: range.to, to: range.from }],
    ['an empty range', { from: range.from, to: range.from }],
    ['a bad asset id', { assetId: 'asset-1' }],
    ['an unpublished event type', { assetId, eventType: 'asset.queued' }],
    [
      'the removed progress event',
      { assetId, eventType: 'asset.processing.progress' },
    ],
    ['pending status', { assetId, status: 'pending' }],
    ['a date without offset', { from: '2026-12-01T00:00:00', to: range.to }],
    ['an unknown field', { assetId, force: true }],
    ['a string dryRun', { assetId, dryRun: 'true' }],
  ])('refuses %s', (_case, body) => {
    expect(replayEventsRequestSchema.safeParse(body).success).toBe(false);
  });
});

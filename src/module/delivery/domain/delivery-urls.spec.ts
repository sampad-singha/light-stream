import {
  downloadUrl,
  playBase,
  playLifetimeMs,
  viewBase,
  VIEW_FILES,
  type DeliveryLifetimes,
} from './delivery-urls.js';

const H = 3_600_000;
const lifetimes: DeliveryLifetimes = {
  play: { extraMs: H, minMs: H, maxMs: 6 * H },
  viewMs: 24 * H,
  downloadMs: H,
};
const aid = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';

describe('playLifetimeMs', () => {
  it.each([
    [5 * 60, 65 * 60_000], // a 5-minute clip: duration + 1 h
    [2 * 3600, 3 * H], // 2 h: duration + 1 h
    [5.5 * 3600, 6 * H], // capped at 6 h
    [undefined, 6 * H], // unknown: the maximum
  ])('%s s → %i ms', (duration, expected) => {
    expect(playLifetimeMs(duration, lifetimes)).toBe(expected);
  });
});

describe('delivery URLs', () => {
  it('builds the edge paths of ADR 023', () => {
    expect(playBase('https://media.example.test/', aid, 1, 'TOKEN')).toBe(
      `https://media.example.test/play/${aid}/v1/TOKEN/`,
    );
    expect(viewBase('https://media.example.test', aid, 'TOKEN')).toBe(
      `https://media.example.test/view/${aid}/TOKEN/`,
    );
    expect(
      downloadUrl(
        'https://media.example.test',
        aid,
        'TOKEN',
        'Week 1/講義.pdf',
      ),
    ).toBe(
      `https://media.example.test/download/${aid}/TOKEN/Week%201%2F%E8%AC%9B%E7%BE%A9.pdf`,
    );
    expect([
      VIEW_FILES.image,
      VIEW_FILES.variant('w640'),
      VIEW_FILES.poster(2),
    ]).toEqual(['file', 'images/w640.webp', 'v2/poster.jpg']);
  });
});

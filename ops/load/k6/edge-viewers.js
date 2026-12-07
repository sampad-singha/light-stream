// Load test for the REAL edge (pending manual check, docs/manual-checks.md): many viewers
// playing one video through the deployed Worker. Measures the edge cache hit rate after
// warm-up (target > 95 %, from X-Edge-Cache) and how many reads reach R2 (the MISS count).
// Needs a staging asset already played once, and play tokens for it (one per viewer is
// fine; the cache key has no token). Never run it against production.
//
//   k6 run -e MEDIA_BASE=https://media-staging.example.com/play/ast_…/v1 \
//          -e TOKENS=v1.a.b,v1.c.d -e VIEWERS=200 -e DURATION=5m ops/load/k6/edge-viewers.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Rate } from 'k6/metrics';

const BASE = __ENV.MEDIA_BASE; // …/play/{assetId}/v{pv}
const TOKENS = (__ENV.TOKENS || '').split(',').filter(Boolean);
const VIEWERS = Number(__ENV.VIEWERS || 100);
const WARM_UP_SECONDS = Number(__ENV.WARM_UP_SECONDS || 60);

const cacheHit = new Rate('edge_cache_hit');
const storageReads = new Counter('edge_storage_reads');

export const options = {
  scenarios: {
    viewers: {
      executor: 'constant-vus',
      vus: VIEWERS,
      duration: __ENV.DURATION || '5m',
    },
  },
  thresholds: {
    edge_cache_hit: [{ threshold: 'rate>0.95', abortOnFail: false }],
  },
};

function uris(playlist) {
  return playlist
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

export default function () {
  const token = TOKENS[__VU % TOKENS.length];
  const base = `${BASE}/${token}/`;
  const master = http.get(`${base}master.m3u8`, { tags: { name: 'master' } });
  if (!check(master, { 'master 200': (r) => r.status === 200 })) return;
  const variant = uris(master.body)[0];
  const folder = variant.slice(0, variant.lastIndexOf('/') + 1);
  const playlist = http.get(`${base}${variant}`, {
    tags: { name: 'playlist' },
  });
  for (const segment of uris(playlist.body)) {
    const res = http.get(`${base}${folder}${segment}`, {
      tags: { name: 'segment' },
    });
    check(res, { 'segment 200': (r) => r.status === 200 });
    const status = res.headers['X-Edge-Cache'];
    // The hit rate counts after the warm-up, when every segment has been fetched once.
    if ((Date.now() - exec.scenario.startTime) / 1000 > WARM_UP_SECONDS) {
      cacheHit.add(status === 'HIT');
    }
    if (status !== 'HIT') storageReads.add(1);
    sleep(1); // a viewer fetches a segment every few seconds; 1 s keeps the load high
  }
}

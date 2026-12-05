/**
 * The delivery-token test vectors (docs/delivery-token-vectors.json), built with the reference
 * implementation. Streaming's tests, the edge Worker's tests and Main's team all check against
 * the same file. Regenerate with `npm run delivery:vectors` after a spec change; a unit test
 * fails while the file is stale.
 *
 * The secrets are test values, published on purpose. Never use them anywhere real.
 */
import { createHmac } from 'node:crypto';
import {
  signDeliveryToken,
  verifyDeliveryToken,
  type DeliveryClaims,
  type DeliveryRequest,
  type VerifyResult,
} from '../../src/lib/delivery/delivery-token.js';

const KEYS = {
  current: {
    kid: 'dk-test-2026-12',
    secret: 'test-only-delivery-secret-current-6f1c2a9e',
  },
  previous: {
    kid: 'dk-test-2026-11',
    secret: 'test-only-delivery-secret-previous-0b7d44e1',
  },
  retired: {
    kid: 'dk-test-2026-05',
    secret: 'test-only-delivery-secret-retired-93aa0c57',
  },
};
/** The verifier's key set: current + previous (the retired key is gone). */
const VERIFIER_KEYS = {
  [KEYS.current.kid]: KEYS.current.secret,
  [KEYS.previous.kid]: KEYS.previous.secret,
};
const ASSET = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';
const OTHER_ASSET = 'ast_01JF2V7Q3W9X8Y7Z6A5B4C3D2E';
const NOW = 1_796_472_000; // 2026-12-05T12:00:00Z
const SKEW = 60;
const MAX_LIFETIME = 86_400;

const play = (
  exp: number,
  extra: Partial<DeliveryClaims> = {},
): DeliveryClaims => ({
  aid: ASSET,
  scp: 'play',
  pv: 1,
  exp,
  kid: KEYS.current.kid,
  ...extra,
});

/** Signs arbitrary JSON text (for the cases the reference signer won't produce). */
function signRaw(json: string, secret: string, version = 'v1'): string {
  const claimsPart = Buffer.from(json, 'utf8').toString('base64url');
  const signature = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${version}.${claimsPart}`, 'ascii')
    .digest('base64url');
  return `${version}.${claimsPart}.${signature}`;
}

function tamperClaims(token: string): string {
  const [version, claimsPart, signature] = token.split('.') as [
    string,
    string,
    string,
  ];
  const claims = JSON.parse(
    Buffer.from(claimsPart, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  claims.aid = OTHER_ASSET;
  return `${version}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
}

function tamperSignature(token: string): string {
  const last = token.at(-2) === 'A' ? 'B' : 'A';
  return `${token.slice(0, -2)}${last}${token.at(-1)}`;
}

interface VerificationCase {
  name: string;
  token: string;
  now: number;
  request: DeliveryRequest;
  expected:
    { ok: true; claims: DeliveryClaims } | { ok: false; reason: string };
}

export function buildDeliveryTokenVectors() {
  const exp = NOW + 3 * 3600;
  const signing = [
    { name: 'play', secretOf: 'current', claims: play(exp) },
    {
      name: 'view',
      secretOf: 'current',
      claims: {
        aid: ASSET,
        scp: 'view',
        exp: NOW + 86_400,
        kid: KEYS.current.kid,
      } as DeliveryClaims,
    },
    {
      name: 'download with a session id',
      secretOf: 'current',
      claims: {
        aid: ASSET,
        scp: 'download',
        exp: NOW + 3600,
        kid: KEYS.current.kid,
        sid: 'sess_9fK2mQ7xLp',
      } as DeliveryClaims,
    },
  ].map((c) => ({
    ...c,
    token: signDeliveryToken(
      c.claims,
      KEYS[c.secretOf as keyof typeof KEYS].secret,
    ),
  }));

  const playToken = signing[0]!.token;
  const playRequest: DeliveryRequest = {
    scope: 'play',
    assetId: ASSET,
    profileVersion: 1,
  };
  const cases: Omit<VerificationCase, 'expected'>[] = [
    {
      name: 'valid play token',
      token: playToken,
      now: NOW,
      request: playRequest,
    },
    {
      name: 'valid view token',
      token: signing[1]!.token,
      now: NOW,
      request: { scope: 'view', assetId: ASSET },
    },
    {
      name: 'valid download token with a session id',
      token: signing[2]!.token,
      now: NOW,
      request: { scope: 'download', assetId: ASSET },
    },
    {
      name: 'signed with the previous key (rotation)',
      token: signDeliveryToken(
        play(exp, { kid: KEYS.previous.kid }),
        KEYS.previous.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'signed with a retired key',
      token: signDeliveryToken(
        play(exp, { kid: KEYS.retired.kid }),
        KEYS.retired.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'a key id it does not have, signed with the current secret',
      token: signDeliveryToken(
        play(exp, { kid: 'dk-unknown' }),
        KEYS.current.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'expired, at the edge of the skew',
      token: playToken,
      now: exp + SKEW,
      request: playRequest,
    },
    {
      name: 'expired, past the skew',
      token: playToken,
      now: exp + SKEW + 1,
      request: playRequest,
    },
    {
      name: 'expires further ahead than 24 h',
      token: signDeliveryToken(
        play(NOW + MAX_LIFETIME + SKEW + 1),
        KEYS.current.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'expires exactly 24 h ahead (plus skew)',
      token: signDeliveryToken(
        play(NOW + MAX_LIFETIME + SKEW),
        KEYS.current.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'wrong scope: a play token on a view path',
      token: playToken,
      now: NOW,
      request: { scope: 'view', assetId: ASSET },
    },
    {
      name: 'wrong scope: a view token on a download path',
      token: signing[1]!.token,
      now: NOW,
      request: { scope: 'download', assetId: ASSET },
    },
    {
      name: 'wrong asset',
      token: playToken,
      now: NOW,
      request: { scope: 'play', assetId: OTHER_ASSET, profileVersion: 1 },
    },
    {
      name: 'wrong profile version',
      token: playToken,
      now: NOW,
      request: { scope: 'play', assetId: ASSET, profileVersion: 2 },
    },
    {
      name: 'tampered claims',
      token: tamperClaims(playToken),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'tampered signature',
      token: tamperSignature(playToken),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'claims in another order, with an unknown claim (verifiers never re-serialize)',
      token: signRaw(
        JSON.stringify({
          kid: KEYS.current.kid,
          exp,
          future: 'ignored',
          pv: 1,
          scp: 'play',
          aid: ASSET,
        }),
        KEYS.current.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'a play token without pv',
      token: signRaw(
        JSON.stringify({ aid: ASSET, scp: 'play', exp, kid: KEYS.current.kid }),
        KEYS.current.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'an unknown scope',
      token: signRaw(
        JSON.stringify({
          aid: ASSET,
          scp: 'admin',
          exp,
          kid: KEYS.current.kid,
        }),
        KEYS.current.secret,
      ),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'an asset id that is not one',
      token: signRaw(
        JSON.stringify({
          aid: '../etc',
          scp: 'view',
          exp,
          kid: KEYS.current.kid,
        }),
        KEYS.current.secret,
      ),
      now: NOW,
      request: { scope: 'view', assetId: '../etc' },
    },
    {
      name: 'version prefix v2',
      token: signRaw(JSON.stringify(play(exp)), KEYS.current.secret, 'v2'),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'two parts only',
      token: playToken.split('.').slice(0, 2).join('.'),
      now: NOW,
      request: playRequest,
    },
    {
      name: 'not base64url',
      token: `v1.${'+'.repeat(20)}.${'/'.repeat(43)}`,
      now: NOW,
      request: playRequest,
    },
  ];
  const verification: VerificationCase[] = cases.map((c) => ({
    ...c,
    expected: simplify(
      verifyDeliveryToken(c.token, c.request, {
        keys: VERIFIER_KEYS,
        nowSeconds: c.now,
        clockSkewSeconds: SKEW,
        maxLifetimeSeconds: MAX_LIFETIME,
      }),
    ),
  }));

  return {
    description:
      'Delivery token v1 test vectors (ADR 023 §1). Test secrets only. ' +
      'Generated by scripts/delivery/token-vectors.ts; do not edit by hand.',
    keys: {
      signers: {
        current: KEYS.current,
        previous: KEYS.previous,
        retired: KEYS.retired,
      },
      verifier: VERIFIER_KEYS,
    },
    clockSkewSeconds: SKEW,
    maxLifetimeSeconds: MAX_LIFETIME,
    signing: signing.map(({ name, secretOf, claims, token }) => ({
      name,
      key: secretOf,
      claims,
      token,
    })),
    verification,
    routes: ROUTES,
  };
}

function simplify(result: VerifyResult) {
  return result.ok
    ? { ok: true as const, claims: result.claims }
    : { ok: false as const, reason: result.reason };
}

/**
 * Edge paths and the object each one reads (ADR 023 §2). `objectKeys` names the
 * `ObjectKeys` function that builds the same key in Streaming, so a test can tie them.
 * `expected: null` is a path the edge refuses (404).
 */
const T = 'TOKEN';
const ROUTES = [
  {
    path: `/play/${ASSET}/v1/${T}/master.m3u8`,
    expected: {
      scope: 'play',
      assetId: ASSET,
      profileVersion: 1,
      objectKey: `outputs/${ASSET}/v1/master.m3u8`,
      cacheKey: `/play/${ASSET}/v1/master.m3u8`,
    },
    objectKeys: ['hlsMaster', ASSET, 1],
  },
  {
    path: `/play/${ASSET}/v1/${T}/720p/index.m3u8`,
    expected: {
      scope: 'play',
      assetId: ASSET,
      profileVersion: 1,
      objectKey: `outputs/${ASSET}/v1/720p/index.m3u8`,
      cacheKey: `/play/${ASSET}/v1/720p/index.m3u8`,
    },
    objectKeys: ['hlsRenditionPlaylist', ASSET, 1, '720p'],
  },
  {
    path: `/play/${ASSET}/v2/${T}/audio/init.mp4`,
    expected: {
      scope: 'play',
      assetId: ASSET,
      profileVersion: 2,
      objectKey: `outputs/${ASSET}/v2/audio/init.mp4`,
      cacheKey: `/play/${ASSET}/v2/audio/init.mp4`,
    },
    objectKeys: ['hlsInitSegment', ASSET, 2, 'audio'],
  },
  {
    path: `/play/${ASSET}/v1/${T}/1080p/seg_12.m4s`,
    expected: {
      scope: 'play',
      assetId: ASSET,
      profileVersion: 1,
      objectKey: `outputs/${ASSET}/v1/1080p/seg_12.m4s`,
      cacheKey: `/play/${ASSET}/v1/1080p/seg_12.m4s`,
    },
    objectKeys: ['hlsSegment', ASSET, 1, '1080p', 12],
  },
  {
    path: `/play/${ASSET}/v1/${T}/thumbs/thumbnails.vtt`,
    expected: {
      scope: 'play',
      assetId: ASSET,
      profileVersion: 1,
      objectKey: `outputs/${ASSET}/v1/thumbs/thumbnails.vtt`,
      cacheKey: `/play/${ASSET}/v1/thumbs/thumbnails.vtt`,
    },
    objectKeys: ['thumbnail', ASSET, 1, 'thumbnails.vtt'],
  },
  {
    path: `/play/${ASSET}/v1/${T}/thumbs/sheet_000.jpg`,
    expected: {
      scope: 'play',
      assetId: ASSET,
      profileVersion: 1,
      objectKey: `outputs/${ASSET}/v1/thumbs/sheet_000.jpg`,
      cacheKey: `/play/${ASSET}/v1/thumbs/sheet_000.jpg`,
    },
    objectKeys: ['thumbnail', ASSET, 1, 'sheet_000.jpg'],
  },
  {
    path: `/view/${ASSET}/${T}/file`,
    expected: {
      scope: 'view',
      assetId: ASSET,
      objectKey: `outputs/${ASSET}/file`,
      cacheKey: `/view/${ASSET}/file`,
    },
    objectKeys: ['deliveredFile', ASSET],
  },
  {
    path: `/view/${ASSET}/${T}/images/w640.webp`,
    expected: {
      scope: 'view',
      assetId: ASSET,
      objectKey: `outputs/${ASSET}/images/w640.webp`,
      cacheKey: `/view/${ASSET}/images/w640.webp`,
    },
    objectKeys: ['imageVariant', ASSET, 'w640', 'webp'],
  },
  {
    path: `/view/${ASSET}/${T}/v1/poster.jpg`,
    expected: {
      scope: 'view',
      assetId: ASSET,
      objectKey: `outputs/${ASSET}/v1/poster.jpg`,
      cacheKey: `/view/${ASSET}/v1/poster.jpg`,
    },
    objectKeys: ['poster', ASSET, 1],
  },
  {
    path: `/download/${ASSET}/${T}/Week%201%20notes.pdf`,
    expected: {
      scope: 'download',
      assetId: ASSET,
      objectKey: `outputs/${ASSET}/file`,
      cacheKey: `/download/${ASSET}`,
      fileName: 'Week 1 notes.pdf',
    },
    objectKeys: ['deliveredFile', ASSET],
  },
  {
    path: `/download/${ASSET}/${T}/%E8%AC%9B%E7%BE%A9%E3%83%8E%E3%83%BC%E3%83%88.pdf`,
    expected: {
      scope: 'download',
      assetId: ASSET,
      objectKey: `outputs/${ASSET}/file`,
      cacheKey: `/download/${ASSET}`,
      fileName: '講義ノート.pdf',
    },
    objectKeys: ['deliveredFile', ASSET],
  },
  // Refused: outside the scope's files, traversal, bad ids or versions.
  { path: `/play/${ASSET}/v1/${T}/poster.jpg`, expected: null },
  { path: `/play/${ASSET}/v1/${T}/../file`, expected: null },
  { path: `/play/${ASSET}/v1/${T}/720p/seg_-1.m4s`, expected: null },
  { path: `/play/${ASSET}/v0/${T}/master.m3u8`, expected: null },
  { path: `/play/${ASSET}/${T}/master.m3u8`, expected: null },
  { path: `/view/${ASSET}/${T}/master.m3u8`, expected: null },
  { path: `/view/${ASSET}/${T}/images/../file`, expected: null },
  { path: `/view/ast_not-an-id/${T}/file`, expected: null },
  { path: `/download/${ASSET}/${T}`, expected: null },
  { path: `/originals/${ASSET}/${T}/source`, expected: null },
];

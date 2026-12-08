/**
 * Generates staging's own secrets into .env.staging (git-ignored), never to the console
 * (docs/cloudflare-staging-setup.md):
 *
 *   npm run staging:secrets                       all three that are still empty
 *   npm run staging:secrets -- --only delivery    delivery | webhook | service-auth (comma-separated)
 *   npm run staging:secrets -- --rotate delivery  a new delivery key; the old one becomes previous
 *   npm run staging:secrets -- --force            replace values that are already set
 *
 * - delivery: DELIVERY_SIGNING_KEY_ID / _SECRET (Streaming signs; the Worker's DELIVERY_KEYS and
 *   Main get the same pair: npm run staging:worker-secret)
 * - webhook: WEBHOOK_SIGNING_KEY_ID / _SECRET (Main verifies with the same pair)
 * - service-auth: an Ed25519 keypair for Main's service tokens. Streaming gets only the public
 *   key (SERVICE_AUTH_CURRENT_*); the private key is Main's, so it goes to
 *   .keys/staging/service-auth/<kid>.private.pem (git-ignored), not into Streaming's env file.
 *
 * Only variable names, key ids and file paths are printed.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateServiceKeyPair } from '../service-auth/keys.js';
import {
  assertGitIgnored,
  ensureStagingEnv,
  envFilePath,
  readStagingEnv,
  setStagingValues,
} from './env-file.js';

const KINDS = ['delivery', 'webhook', 'service-auth'] as const;
type Kind = (typeof KINDS)[number];

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = envFilePath(args);
const force = args.includes('--force');
const rotate = option('rotate')?.split(',') as Kind[] | undefined;
const only = (option('only')?.split(',') ?? rotate ?? [...KINDS]) as Kind[];
for (const kind of only) {
  if (!KINDS.includes(kind))
    throw new Error(`Unknown kind: ${kind} (${KINDS.join(', ')})`);
}

const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
const kid = (prefix: string) =>
  `${prefix}-staging-${stamp}-${randomBytes(2).toString('hex')}`;
/** 32 random bytes, base64 (44 characters): what the service and the Worker require. */
const secret = () => randomBytes(32).toString('base64');

ensureStagingEnv(file);
assertGitIgnored(file);
const current = readStagingEnv(file).values;

const plans: Record<
  Kind,
  () => { values: Record<string, string>; note: string }
> = {
  delivery: () => {
    const id = kid('dk');
    const previous: Record<string, string> =
      rotate?.includes('delivery') && current.DELIVERY_SIGNING_KEY_ID
        ? {
            DELIVERY_PREVIOUS_SIGNING_KEY_ID: current.DELIVERY_SIGNING_KEY_ID,
            DELIVERY_PREVIOUS_SIGNING_SECRET:
              current.DELIVERY_SIGNING_SECRET ?? '',
          }
        : {};
    return {
      values: {
        DELIVERY_SIGNING_KEY_ID: id,
        DELIVERY_SIGNING_SECRET: secret(),
        ...previous,
      },
      note: previous.DELIVERY_PREVIOUS_SIGNING_KEY_ID
        ? `delivery key "${id}" (previous: "${previous.DELIVERY_PREVIOUS_SIGNING_KEY_ID}")`
        : `delivery key "${id}"`,
    };
  },
  webhook: () => {
    const id = kid('wh');
    return {
      values: { WEBHOOK_SIGNING_KEY_ID: id, WEBHOOK_SIGNING_SECRET: secret() },
      note: `webhook key "${id}"`,
    };
  },
  'service-auth': () => {
    const id = kid('main');
    const pair = generateServiceKeyPair(id);
    const dir = join('.keys', 'staging', 'service-auth');
    mkdirSync(dir, { recursive: true });
    const privatePath = join(dir, `${id}.private.pem`);
    writeFileSync(privatePath, pair.privateKeyPem);
    chmodSync(privatePath, 0o600);
    writeFileSync(join(dir, `${id}.public.pem`), pair.publicKeyPem);
    // A rotation keeps the old public key as previous: tokens Main signed with it still pass.
    const previous: Record<string, string> =
      rotate?.includes('service-auth') && current.SERVICE_AUTH_CURRENT_KID
        ? {
            SERVICE_AUTH_PREVIOUS_KID: current.SERVICE_AUTH_CURRENT_KID,
            SERVICE_AUTH_PREVIOUS_PUBLIC_KEY:
              current.SERVICE_AUTH_CURRENT_PUBLIC_KEY ?? '',
          }
        : {};
    return {
      values: {
        SERVICE_AUTH_CURRENT_KID: id,
        SERVICE_AUTH_CURRENT_PUBLIC_KEY: pair.publicKeyBase64,
        ...previous,
      },
      note: `service-token key "${id}"${previous.SERVICE_AUTH_PREVIOUS_KID ? ` (previous: "${previous.SERVICE_AUTH_PREVIOUS_KID}")` : ''}; Main's private key: ${privatePath} (git-ignored)`,
    };
  },
};

const firstKey: Record<Kind, string> = {
  delivery: 'DELIVERY_SIGNING_SECRET',
  webhook: 'WEBHOOK_SIGNING_SECRET',
  'service-auth': 'SERVICE_AUTH_CURRENT_PUBLIC_KEY',
};

let wrote = 0;
for (const kind of only) {
  const replacing = force || rotate?.includes(kind);
  if (current[firstKey[kind]] && !replacing) {
    console.log(
      `- ${kind}: already set in ${file}, kept (--force or --rotate ${kind} to replace)`,
    );
    continue;
  }
  const { values, note } = plans[kind]();
  setStagingValues(file, values);
  wrote += 1;
  console.log(
    `- ${kind}: wrote ${Object.keys(values).join(', ')} to ${file}: ${note}`,
  );
}
if (wrote > 0) {
  console.log(
    `\nNext: give Main the same values from ${file} through its own secret store (never chat or email),` +
      `\nand put the delivery key into the Worker: npm run staging:worker-secret`,
  );
}

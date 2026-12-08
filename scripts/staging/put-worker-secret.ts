/**
 * Puts the delivery keys into the staging Worker as its `DELIVERY_KEYS` secret
 * (docs/cloudflare-staging-setup.md §9), from .env.staging, through wrangler's stdin: the value
 * never reaches the console or the shell history.
 *
 *   npm run staging:worker-secret                     current key (+ previous during a rotation)
 *   npm run staging:worker-secret -- --drop-previous  current key only (rotation finished)
 *   npm run staging:worker-secret -- --dry-run        which key ids it would set; wrangler not called
 *
 * Needs `npx wrangler login` (or CLOUDFLARE_API_TOKEN with Workers Scripts: Edit) first.
 * DELIVERY_KEYS = {"<DELIVERY_SIGNING_KEY_ID>": "<DELIVERY_SIGNING_SECRET>", and the
 * DELIVERY_PREVIOUS_SIGNING_* pair if set}: the Worker accepts every key in it.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { assertGitIgnored, envFilePath, readStagingEnv } from './env-file.js';

const args = process.argv.slice(2);
const file = envFilePath(args);
const environment = 'staging';

assertGitIgnored(file);
const env = readStagingEnv(file).values;
const keys: Record<string, string> = {};
const add = (id?: string, secret?: string) => {
  if (!id || !secret) return;
  if (secret.length < 32) {
    throw new Error(
      `The secret for "${id}" is shorter than 32 characters (the Worker refuses it)`,
    );
  }
  keys[id] = secret;
};
add(env.DELIVERY_SIGNING_KEY_ID, env.DELIVERY_SIGNING_SECRET);
if (!args.includes('--drop-previous')) {
  add(
    env.DELIVERY_PREVIOUS_SIGNING_KEY_ID,
    env.DELIVERY_PREVIOUS_SIGNING_SECRET,
  );
}
if (!env.DELIVERY_SIGNING_KEY_ID || Object.keys(keys).length === 0) {
  throw new Error(
    `No DELIVERY_SIGNING_KEY_ID / DELIVERY_SIGNING_SECRET in ${file}: npm run staging:secrets -- --only delivery`,
  );
}

if (args.includes('--dry-run')) {
  console.log(
    `Would set DELIVERY_KEYS of the ${environment} Worker from ${file}: key ids ${Object.keys(
      keys,
    )
      .map((k) => `"${k}"`)
      .join(', ')} (dry run: wrangler not called)`,
  );
  process.exit(0);
}

const worker = resolve('edge/cloudflare-worker');
const child = spawn(
  process.execPath,
  [
    resolve(worker, 'node_modules/wrangler/bin/wrangler.js'),
    'secret',
    'put',
    'DELIVERY_KEYS',
    '--env',
    environment,
  ],
  { cwd: worker, stdio: ['pipe', 'inherit', 'inherit'] },
);
child.stdin.end(JSON.stringify(keys));
const [code] = (await once(child, 'exit')) as [number | null];
if (code !== 0) {
  console.error(`wrangler secret put failed (exit ${code})`);
  process.exit(code ?? 1);
}
console.log(
  `DELIVERY_KEYS of the ${environment} Worker set from ${file}: key ids ${Object.keys(
    keys,
  )
    .map((k) => `"${k}"`)
    .join(', ')}`,
);

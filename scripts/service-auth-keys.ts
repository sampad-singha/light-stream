/**
 * Service-token keys for local development (docs/service-auth.md).
 *
 *   npm run keys:generate                  new keypair, set as current in .env
 *   npm run keys:generate -- --rotate      new keypair; the old current becomes previous
 *   npm run keys:generate -- --print-env   only print the env lines (CI → $GITHUB_ENV)
 *   npm run token:dev                      sign a token with the current dev key
 *   npm run token:dev -- --admin           ... with scope streaming:admin too (admin routes)
 *
 * Private keys go to .keys/service-auth/ (git-ignored). In production Main generates and
 * keeps its own private key; Streaming is only ever given the public key.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { serviceClaims, signToken } from './service-auth/jwt.js';
import { generateServiceKeyPair } from './service-auth/keys.js';

const KEY_DIR = join(process.cwd(), '.keys', 'service-auth');
const ENV_FILE = join(process.cwd(), '.env');
const [command, ...args] = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function readEnvFile(): Record<string, string> {
  if (!existsSync(ENV_FILE)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^"(.*)"$/, '$1');
  }
  return values;
}

function setEnvValues(values: Record<string, string | undefined>): void {
  let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const pattern = new RegExp(`^${key}=.*$`, 'm');
    text = pattern.test(text)
      ? text.replace(pattern, `${key}=${value}`)
      : `${text.trimEnd()}\n${key}=${value}\n`;
  }
  writeFileSync(ENV_FILE, text);
}

function generate(): void {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const kid = option('kid') ?? `dev-${date}-${randomBytes(2).toString('hex')}`;
  const pair = generateServiceKeyPair(kid);

  mkdirSync(KEY_DIR, { recursive: true });
  const privatePath = join(KEY_DIR, `${kid}.private.pem`);
  writeFileSync(privatePath, pair.privateKeyPem);
  chmodSync(privatePath, 0o600);
  writeFileSync(join(KEY_DIR, `${kid}.public.pem`), pair.publicKeyPem);

  const current = {
    SERVICE_AUTH_CURRENT_KID: kid,
    SERVICE_AUTH_CURRENT_PUBLIC_KEY: pair.publicKeyBase64,
  };
  if (flag('print-env')) {
    for (const [key, value] of Object.entries(current)) {
      console.log(`${key}=${value}`);
    }
    return;
  }

  const env = readEnvFile();
  const previous =
    flag('rotate') && env.SERVICE_AUTH_CURRENT_KID
      ? {
          SERVICE_AUTH_PREVIOUS_KID: env.SERVICE_AUTH_CURRENT_KID,
          SERVICE_AUTH_PREVIOUS_PUBLIC_KEY: env.SERVICE_AUTH_CURRENT_PUBLIC_KEY,
        }
      : {};
  setEnvValues({ ...current, ...previous });
  console.log(`New service-token key "${kid}"`);
  console.log(`  private key: ${privatePath} (git-ignored)`);
  console.log(
    previous.SERVICE_AUTH_PREVIOUS_KID
      ? `  .env: current = ${kid}, previous = ${previous.SERVICE_AUTH_PREVIOUS_KID}`
      : `  .env: current = ${kid}`,
  );
}

function token(): void {
  const env = { ...readEnvFile(), ...process.env };
  const kid = option('kid') ?? env.SERVICE_AUTH_CURRENT_KID;
  if (!kid) {
    throw new Error('No kid: run `npm run keys:generate` first, or pass --kid');
  }
  const privatePath = join(KEY_DIR, `${kid}.private.pem`);
  if (!existsSync(privatePath)) {
    throw new Error(`No private key for "${kid}" at ${privatePath}`);
  }
  const lifetimeSeconds = Number(
    option('ttl') ?? env.SERVICE_AUTH_TOKEN_MAX_LIFETIME_SECONDS ?? 300,
  );
  console.log(
    signToken({
      key: readFileSync(privatePath, 'utf8'),
      kid,
      claims: serviceClaims({
        lifetimeSeconds,
        issuer: env.SERVICE_AUTH_ISSUER,
        audience: env.SERVICE_AUTH_AUDIENCE,
        subject: env.SERVICE_AUTH_SUBJECT,
        scope: flag('admin')
          ? 'streaming:internal streaming:admin'
          : 'streaming:internal',
      }),
    }),
  );
}

if (command === 'generate') generate();
else if (command === 'token') token();
else {
  console.error(
    'Usage: service-auth-keys.ts generate [--kid <kid>] [--rotate] [--print-env] | token [--kid <kid>] [--ttl <seconds>] [--admin]',
  );
  process.exit(1);
}

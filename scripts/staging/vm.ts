/**
 * The staging VM (docs/oracle-staging.md), driven from this machine over SSH:
 *
 *   npm run staging:push     upload the code and .env.staging, build the images on the VM,
 *                            apply the migrations, (re)start the api and the worker
 *   npm run staging:tunnel   the VM's api on localhost here, and webhooks from the VM to the
 *                            test console (npm run console); keep it open while you test
 *   npm run staging:status   containers, memory and disk
 *   npm run staging:logs     the api's and the worker's logs (`-- worker`: one of them)
 *   npm run staging:stop     stop the api and the worker (the data stays)
 *   npm run staging:start    start them again
 *
 * Options: --host <ssh host> (default light-stream-staging, the alias in ~/.ssh/config),
 * --file <env file> (default .env.staging).
 *
 * Secrets: the env file goes to the VM through ssh's stdin, into a file only its owner can read
 * (~/light-stream-config/app.env); nothing is printed. The database and Redis passwords are
 * generated on the VM (~/light-stream-config/compose.env) and never leave it. Main's private
 * key never goes to the VM: the test console runs on this machine.
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { envSchema } from '../../src/config/env.schema.js';
import { assertGitIgnored, envFilePath, readStagingEnv } from './env-file.js';

const args = process.argv.slice(2);
const command = args[0];
const host = option('--host') ?? 'light-stream-staging';
const file = envFilePath(args);

const COMPOSE =
  'cd "$HOME/light-stream" && docker compose -f docker-compose.staging.yml --env-file "$HOME/light-stream-config/compose.env"';
const SERVICES = ['api', 'worker', 'postgres', 'redis', 'cloudflared'];
/** Paths that must never leave this machine, even if git doesn't ignore them. */
const SECRET_PATHS = [
  /(^|\/)\.env(\.|$)/,
  /(^|\/)\.keys\//,
  /\.pem$/,
  /\.key$/,
];

/** Values the compose file sets on the VM, over the env file's (docker-compose.staging.yml). */
const VM_OVERRIDES = {
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  DATABASE_URL: 'postgresql://streaming:x@127.0.0.1:5432/streaming_staging',
  REDIS_URL: 'redis://:x@127.0.0.1:6379/0',
  FFMPEG_PATH: '/usr/local/bin/ffmpeg',
  FFPROBE_PATH: '/usr/local/bin/ffprobe',
  WORKER_TEMP_DIR: '/work',
};

// Ctrl+C reaches ssh too: let it close the connection, then end without an error.
let interrupted = false;
process.on('SIGINT', () => {
  interrupted = true;
});

try {
  switch (command) {
    case 'push':
      await push();
      break;
    case 'tunnel':
      await tunnel();
      break;
    case 'status':
      await ssh(`${COMPOSE} ps; echo; free -h; echo; df -h /`);
      break;
    case 'logs': {
      const service = args[1] && !args[1].startsWith('--') ? args[1] : '';
      if (service && !SERVICES.includes(service)) {
        throw new Error(`unknown service "${service}": ${SERVICES.join(', ')}`);
      }
      await ssh(`${COMPOSE} logs --tail 200 -f ${service || 'api worker'}`);
      break;
    }
    case 'stop':
      await ssh(`${COMPOSE} stop api worker`);
      break;
    case 'start':
      await ssh(`${COMPOSE} up -d --wait --wait-timeout 180 api worker`);
      break;
    default:
      throw new Error(
        'usage: tsx scripts/staging/vm.ts push|tunnel|status|logs|stop|start [--host <ssh host>] [--file <env file>]',
      );
  }
} catch (error) {
  if (interrupted) {
    console.log('\nStopped.');
    process.exit(0);
  }
  console.error(`\n✗ ${(error as Error).message}`);
  process.exit(1);
}

// ── push ─────────────────────────────────────────────────────────────────────
async function push(): Promise<void> {
  const envText = checkedEnvFile();
  const version = serviceVersion();

  const files = sourceFiles();
  const work = mkdtempSync(join(tmpdir(), 'light-stream-push-'));
  try {
    const list = join(work, 'files.txt');
    const archive = join(work, 'source.tgz');
    writeFileSync(list, `${files.join('\n')}\n`);
    execFileSync(tarCommand(), ['-czf', archive, '-T', list], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const mb = (statSync(archive).size / 1024 / 1024).toFixed(1);

    step(`Connecting to ${host}`);
    await ssh('echo "connected to $(hostname), $(uname -m)"');

    step(
      `Uploading ${file} (as ~/light-stream-config/app.env; nothing is printed)`,
    );
    await ssh(
      'umask 077 && mkdir -p "$HOME/light-stream-config" && cat > "$HOME/light-stream-config/app.env.tmp" && mv "$HOME/light-stream-config/app.env.tmp" "$HOME/light-stream-config/app.env"',
      Buffer.from(
        `${envText}\n# Added by npm run staging:push\nSERVICE_VERSION=${version}\n`,
      ),
    );

    step(
      `Uploading the code: ${files.length} files, ${mb} MB (version ${version})`,
    );
    await ssh('cat > /tmp/light-stream.tgz', createReadStream(archive));

    step('Deploying on the VM');
    await ssh('cat > /tmp/light-stream-deploy.sh', Buffer.from(DEPLOY_SCRIPT));
    await ssh(
      'sh /tmp/light-stream-deploy.sh; rc=$?; rm -f /tmp/light-stream-deploy.sh; exit $rc',
    ).catch((error: Error) => {
      throw new Error(
        `${error.message}\n  The deploy stopped on the VM. See why: npm run staging:logs (or staging:status).`,
      );
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  console.log(
    `\n✓ Deployed ${version} to ${host}.\n  Next: npm run staging:tunnel (keep it open), then npm run console in another terminal.`,
  );
}

/** Runs on the VM (sh): config, code swap, build, migrate, start. */
const DEPLOY_SCRIPT = `set -eu
cfg="$HOME/light-stream-config"
code="$HOME/light-stream"
if ! docker info >/dev/null 2>&1; then
  echo "Docker isn't usable by $(whoami) on the VM: install it, then log out and back in (docs/oracle-staging.md, step 4)." >&2
  exit 3
fi
if [ ! -f "$cfg/compose.env" ]; then
  ( umask 077; printf 'POSTGRES_PASSWORD=%s\\nREDIS_PASSWORD=%s\\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > "$cfg/compose.env" )
  echo "Generated the database and Redis passwords (kept on the VM only, in ~/light-stream-config/compose.env)"
fi
rm -rf "$code.new" "$code.old"
mkdir "$code.new"
tar -xzf /tmp/light-stream.tgz -C "$code.new"
rm -f /tmp/light-stream.tgz
if [ -d "$code" ]; then mv "$code" "$code.old"; fi
mv "$code.new" "$code"
rm -rf "$code.old"
cd "$code"
dc() { docker compose -f docker-compose.staging.yml --env-file "$cfg/compose.env" "$@"; }
echo "==> Building the images (the first build takes 10-20 minutes; later ones reuse layers)"
dc --profile migrate build </dev/null
echo "==> Starting PostgreSQL and Redis"
dc up -d --wait postgres redis </dev/null
echo "==> Applying the database migrations"
dc run --rm -T migrate </dev/null
echo "==> Starting the api and the worker"
dc up -d --wait --wait-timeout 180 api worker </dev/null
docker image prune -f >/dev/null
dc ps
`;

/** The env file's text, after checking it can configure the service on the VM. */
function checkedEnvFile(): string {
  assertGitIgnored(file);
  const { values, empty } = readStagingEnv(file);
  if (empty.length) {
    throw new Error(
      `${file} has empty lines (an empty value is not "unset" to the service). Fill or delete:\n  ${empty.join('\n  ')}`,
    );
  }
  const parsed = envSchema.safeParse({ ...values, ...VM_OVERRIDES });
  if (!parsed.success) {
    const secrets = Object.values(values).filter((v) => v.length >= 8);
    const issues = parsed.error.issues.map((issue) => {
      let message = issue.message;
      for (const secret of secrets) message = message.split(secret).join('***');
      return `${issue.path.join('.') || '(file)'}: ${message}`;
    });
    throw new Error(
      `${file} would not start the service on the VM:\n  ${issues.join('\n  ')}`,
    );
  }
  if (values.WEBHOOK_URL && isLocal(values.WEBHOOK_URL)) {
    note(
      'WEBHOOK_URL is local: webhooks reach the test console only while npm run staging:tunnel is open (they retry until then).',
    );
  }
  if (values.DELIVERY_BASE_URL && isLocal(values.DELIVERY_BASE_URL)) {
    note(
      "DELIVERY_BASE_URL is local: playback goes through the console's edge stub on this machine (npm run console).",
    );
  }
  if (values.DATABASE_URL || values.REDIS_URL) {
    note(
      'DATABASE_URL and REDIS_URL are ignored on the VM: it has its own PostgreSQL and Redis.',
    );
  }
  // Rewritten without the VM's own lines, so the compose file's values are the only ones.
  return readFileSync(file, 'utf8')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*SERVICE_VERSION\s*=/.test(line))
    .join('\n')
    .trimEnd();
}

/** Every file git would commit (tracked or new), never an ignored or secret-looking one. */
function sourceFiles(): string[] {
  const listed = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
    .split('\0')
    .filter((path) => path && existsSync(path) && statSync(path).isFile());
  const files = [...new Set(listed)].filter(
    (path) =>
      path.endsWith('.example') || !SECRET_PATHS.some((re) => re.test(path)),
  );
  const skipped = listed.length - files.length;
  if (skipped > 0) {
    note(
      `${skipped} secret-looking file(s) not uploaded (.env*, .keys/, *.pem, *.key).`,
    );
  }
  if (!files.includes('docker-compose.staging.yml')) {
    throw new Error('run this from the repository root');
  }
  return files;
}

function serviceVersion(): string {
  const date = new Date().toISOString().slice(0, 10);
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], {
      encoding: 'utf8',
    }).trim();
    return `${date}-${sha}${dirty ? '-dirty' : ''}`;
  } catch {
    return `${date}-local`;
  }
}

/** Windows' own tar (bsdtar): Git's GNU tar reads "C:\…" as a remote host. */
function tarCommand(): string {
  const windowsTar = process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'tar.exe')
    : '';
  return process.platform === 'win32' && existsSync(windowsTar)
    ? windowsTar
    : 'tar';
}

// ── tunnel ───────────────────────────────────────────────────────────────────
async function tunnel(): Promise<void> {
  const { values } = readStagingEnv(file);
  const apiPort = values.API_PORT ?? '3000';
  const healthPort = values.WORKER_HEALTH_PORT ?? '3001';
  const forwards = [
    '-L',
    `${apiPort}:127.0.0.1:${apiPort}`,
    '-L',
    `${healthPort}:127.0.0.1:${healthPort}`,
  ];
  const lines = [
    `  the VM's api            → http://127.0.0.1:${apiPort} on this machine`,
    `  the VM's worker health  → http://127.0.0.1:${healthPort}`,
  ];
  if (values.WEBHOOK_URL && isLocal(values.WEBHOOK_URL)) {
    const url = new URL(values.WEBHOOK_URL);
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    forwards.push('-R', `${port}:127.0.0.1:${port}`);
    lines.push(
      `  webhooks from the VM    → http://localhost:${port} on this machine (the console)`,
    );
  }
  console.log(
    `Opening the tunnel to ${host}:\n${lines.join('\n')}\n\nNow run npm run console in another terminal and open http://localhost:4200.\nKeep this window open while you test; Ctrl+C closes the tunnel.\n`,
  );
  await run('ssh', [
    ...sshOptions(),
    '-N',
    '-o',
    'ExitOnForwardFailure=yes',
    ...forwards,
    host,
  ]).catch((error: Error) => {
    throw new Error(
      `${error.message}\n  "Address already in use": stop your local api, worker or console first (they use the same ports).`,
    );
  });
}

// ── helpers ──────────────────────────────────────────────────────────────────
function ssh(remote: string, input?: Buffer | Readable): Promise<void> {
  return run('ssh', [...sshOptions(), host, remote], input);
}

function sshOptions(): string[] {
  return [
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ServerAliveInterval=30',
  ];
}

function run(
  cmd: string,
  argv: string[],
  input?: Buffer | Readable,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, {
      stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'],
    });
    child.on('error', (error: NodeJS.ErrnoException) =>
      reject(
        new Error(
          error.code === 'ENOENT'
            ? `${cmd} not found: Windows' OpenSSH client is needed (Settings → System → Optional features)`
            : error.message,
        ),
      ),
    );
    child.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else if (code === 255 && cmd === 'ssh')
        reject(
          new Error(
            `ssh couldn't connect to ${host} (or the connection dropped). Check: ssh ${host}`,
          ),
        );
      else reject(new Error(`${cmd} exited with ${signal ?? code}`));
    });
    if (input && child.stdin) {
      if (Buffer.isBuffer(input)) child.stdin.end(input);
      else input.pipe(child.stdin);
    }
  });
}

function option(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function isLocal(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

function step(message: string): void {
  console.log(`\n==> ${message}`);
}

function note(message: string): void {
  console.log(`  note: ${message}`);
}

import { execSync } from 'node:child_process';
import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  assertTestBucketName,
  assertTestDatabaseName,
  databaseName,
} from '../../support/test-env.js';
import { e2eSettings } from './e2e-env.js';
import { composeSync, saveComposeLogs } from './stack.js';
import { resetToxics } from './toxiproxy.js';

/**
 * Starts the E2E stack (docker-compose.e2e.yml) once per run: infrastructure first, then the
 * migrations and the buckets, then the api and the worker from their images (built here unless
 * E2E_BUILD=false, as in CI, where an earlier step builds them). Removes it afterwards, volumes
 * included, unless E2E_KEEP_STACK=true.
 */
export default async function setup(): Promise<() => void> {
  const settings = e2eSettings();
  assertTestDatabaseName(databaseName(settings.databaseUrl));
  for (const bucket of [settings.storage.originals, settings.storage.outputs]) {
    if (settings.provider === 'r2') assertNonProductionBucket(bucket);
    else assertTestBucketName(bucket);
  }
  const keep = process.env.E2E_KEEP_STACK === 'true';
  const build = process.env.E2E_BUILD !== 'false';

  // A clean slate: the previous run's containers and volumes (if kept) go first.
  composeSync(['--profile', 'small-disk', 'down', '-v', '--remove-orphans']);
  composeSync([
    'up',
    '-d',
    '--wait',
    'postgres',
    'redis',
    'minio',
    'toxiproxy',
  ]);
  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: settings.databaseUrl },
    stdio: 'pipe',
  });
  // R2 buckets are provisioned as infrastructure: they must exist; MinIO's are made here.
  if (settings.provider === 'minio') await createBuckets(settings);
  else await assertBucketsExist(settings);
  await resetToxics();
  composeSync([
    'up',
    '-d',
    '--wait',
    ...(build ? ['--build'] : []),
    'api',
    'worker',
  ]);

  return () => {
    saveComposeLogs();
    if (!keep) {
      composeSync([
        '--profile',
        'small-disk',
        'down',
        '-v',
        '--remove-orphans',
      ]);
    }
  };
}

async function createBuckets(settings: ReturnType<typeof e2eSettings>) {
  const s3 = new S3Client({
    endpoint: settings.storage.endpoint,
    region: settings.storage.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: settings.storage.accessKeyId,
      secretAccessKey: settings.storage.secretAccessKey,
    },
  });
  try {
    for (const Bucket of [
      settings.storage.originals,
      settings.storage.outputs,
    ]) {
      try {
        await s3.send(new HeadBucketCommand({ Bucket }));
      } catch {
        await s3.send(new CreateBucketCommand({ Bucket }));
      }
    }
  } finally {
    s3.destroy();
  }
}

/** The R2 check runs only on a dev, test or staging bucket, never production (by name). */
function assertNonProductionBucket(bucket: string): void {
  if (!/(test|dev|staging)/.test(bucket)) {
    throw new Error(
      `Refusing R2 bucket "${bucket}": its name must contain test, dev or staging.`,
    );
  }
}

async function assertBucketsExist(settings: ReturnType<typeof e2eSettings>) {
  const s3 = new S3Client({
    endpoint: settings.storage.endpoint,
    region: settings.storage.region,
    forcePathStyle: settings.storage.forcePathStyle,
    credentials: {
      accessKeyId: settings.storage.accessKeyId,
      secretAccessKey: settings.storage.secretAccessKey,
    },
  });
  try {
    for (const Bucket of new Set([
      settings.storage.originals,
      settings.storage.outputs,
    ])) {
      await s3.send(new HeadBucketCommand({ Bucket }));
    }
  } finally {
    s3.destroy();
  }
}

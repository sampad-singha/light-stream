import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { envReader, resolveTestStorageBuckets } from './test-env.js';

/**
 * Creates the test buckets if they don't exist. Works against MinIO, and against R2 or S3
 * when the credentials may create buckets (otherwise pre-create them).
 */
export async function setupTestStorage(): Promise<void> {
  const get = envReader();
  const { originals, outputs } = resolveTestStorageBuckets();
  const region = get('STORAGE_REGION') ?? 'us-east-1';
  const client = new S3Client({
    endpoint: get('STORAGE_ENDPOINT') || undefined,
    region,
    forcePathStyle: ['true', '1', 'yes'].includes(
      get('STORAGE_FORCE_PATH_STYLE') ?? '',
    ),
    credentials: {
      accessKeyId: get('STORAGE_ACCESS_KEY_ID') ?? '',
      secretAccessKey: get('STORAGE_SECRET_ACCESS_KEY') ?? '',
    },
  });
  try {
    for (const Bucket of new Set([originals, outputs])) {
      try {
        await client.send(new HeadBucketCommand({ Bucket }));
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } })
          .$metadata?.httpStatusCode;
        if (status !== 404) throw error;
        await client.send(
          new CreateBucketCommand({
            Bucket,
            ...(region !== 'us-east-1' && region !== 'auto'
              ? {
                  CreateBucketConfiguration: {
                    LocationConstraint: region as never,
                  },
                }
              : {}),
          }),
        );
      }
    }
  } finally {
    client.destroy();
  }
}

import { setupTestDatabase } from './setup-database.js';
import { clearTestQueues } from './setup-redis.js';

/** Global setup for suites that need the test database and queues but not the MinIO buckets. */
export default async function setup(): Promise<void> {
  await setupTestDatabase();
  await clearTestQueues();
}

import { setupTestDatabase } from './setup-database.js';
import { clearTestQueues } from './setup-redis.js';
import { setupTestStorage } from './setup-storage.js';

/** Runs once before all integration tests. */
export default async function setup(): Promise<void> {
  await setupTestDatabase();
  await setupTestStorage();
  await clearTestQueues();
}

import { setupTestDatabase } from './setup-database.js';
import { setupTestStorage } from './setup-storage.js';

/** Runs once before all integration tests. */
export default async function setup(): Promise<void> {
  await setupTestDatabase();
  await setupTestStorage();
}

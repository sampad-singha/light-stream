import { setupTestStorage } from './setup-storage.js';

/** Global setup for the storage contract suite alone (`npm run test:storage`): no database. */
export default async function setup(): Promise<void> {
  await setupTestStorage();
}

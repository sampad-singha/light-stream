import { execSync } from 'node:child_process';
import pg from 'pg';
import { databaseName, resolveTestDatabaseUrl } from './test-env.js';

/** Creates the test database if needed, then applies migrations. */
export async function setupTestDatabase(): Promise<void> {
  const testUrl = resolveTestDatabaseUrl();
  const name = databaseName(testUrl);

  const admin = new URL(testUrl);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [name],
    );
    if (!rowCount) {
      await client.query(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
    }
  } finally {
    await client.end();
  }

  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: testUrl },
    stdio: 'pipe',
  });
}

import pg from 'pg';
import { inject } from 'vitest';
import { loadEnv, type Env } from '../../src/platform/config/env.js';

export interface TestDatabase { ownerUrl: string; appUrl: string; drop(): Promise<void> }

/** A private copy of the migrated database. `appUrl` logs in with the application's limited role. */
export const createTestDatabase = async (): Promise<TestDatabase> => {
  const adminUrl = inject('adminUrl');
  const name = `t_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = async (text: string) => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    // Files start together, and Postgres copies a template for one of them at a time.
    try { await client.query('SELECT pg_advisory_lock(1)'); await client.query(text); } finally { await client.end(); }
  };
  await admin(`CREATE DATABASE ${name} TEMPLATE template_kribb`);
  const ownerUrl = adminUrl.replace(/\/postgres$/, `/${name}`);
  return { ownerUrl, appUrl: ownerUrl.replace('owner:owner', 'api:api'), drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
};

export const testEnv = (databaseUrl: string, overrides: NodeJS.ProcessEnv = {}): Env => loadEnv({
  APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: databaseUrl, DATABASE_POOL_SIZE: '10', REDIS_URL: inject('redisUrl'), REDIS_PREFIX: `t-${crypto.randomUUID()}`,
  LOCAL_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'), LOOKUP_HMAC_KEY: Buffer.alloc(32, 2).toString('base64'), ...overrides,
});

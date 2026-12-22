import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { GenericContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { migrateDatabase } from '../src/platform/db/migrate.js';

declare module 'vitest' {
  export interface ProvidedContext { adminUrl: string; redisUrl: string }
}

/** One Postgres and one Redis for the run. Each test file clones the migrated template, so files can't affect each other. */
export default async (project: TestProject) => {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer('postgis/postgis:16-3.4').withDatabase('template_kribb').withUsername('owner').withPassword('owner')
      .withCommand(['postgres', '-c', 'fsync=off', '-c', 'full_page_writes=off', '-c', 'synchronous_commit=off', '-c', 'max_connections=400']).start(),
    new GenericContainer('redis:7-alpine').withExposedPorts(6379).withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/)).start(),
  ]);
  const url = postgres.getConnectionUri();
  await migrateDatabase(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query(`CREATE ROLE api LOGIN PASSWORD 'api' IN ROLE kribb_app`);
  await client.end();
  project.provide('adminUrl', url.replace(/template_kribb$/, 'postgres'));
  project.provide('redisUrl', `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`);
  return async () => { await Promise.all([postgres.stop(), redis.stop()]); };
};

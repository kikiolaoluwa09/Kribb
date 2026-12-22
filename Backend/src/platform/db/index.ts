import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Tx } from '../../contracts/index.js';
import * as schema from './schema.js';

export { schema };
export type Queryable = NodePgDatabase<typeof schema>;

export interface Db {
  /** Reads outside a transaction, on the primary. */
  readonly primary: Queryable;
  /** Search, reports and the console. May lag behind the primary; never decide money or access from it. */
  readonly replica: Queryable;
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Uses the caller's transaction when there is one. */
  on(tx?: Tx): Queryable;
  close(): Promise<void>;
}

/** Contracts pass an opaque Tx; platform and module code turns it back into a Drizzle handle here. */
export const q = (tx: Tx): Queryable => tx as unknown as Queryable;

export const createDb = (opts: { url: string; replicaUrl?: string | undefined; poolSize?: number }): Db => {
  const open = (connectionString: string) => {
    const pool = new pg.Pool({ connectionString, max: opts.poolSize ?? 20, application_name: 'kribb' });
    pool.on('error', () => undefined); // a dropped idle connection is replaced on next use
    return pool;
  };
  const primaryPool = open(opts.url);
  const replicaPool = opts.replicaUrl ? open(opts.replicaUrl) : primaryPool;
  const primary = drizzle(primaryPool, { schema });
  const replica = replicaPool === primaryPool ? primary : drizzle(replicaPool, { schema });
  return {
    primary,
    replica,
    tx: (work) => primary.transaction((t) => work(t as unknown as Tx)),
    on: (tx) => (tx ? q(tx) : primary),
    close: async () => {
      await primaryPool.end();
      if (replicaPool !== primaryPool) await replicaPool.end();
    },
  };
};

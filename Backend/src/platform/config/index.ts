import { asc, isNotNull } from 'drizzle-orm';
import { schema, type Db } from '../db/index.js';
import { CONFIG_KEYS, type ConfigKey, type ConfigValue } from './keys.js';

export { CONFIG_KEYS, type ConfigKey, type ConfigValue, type PlanConfig } from './keys.js';

export interface Config {
  /** The approved value in force at `at`. */
  getConfig<K extends ConfigKey>(key: K, at: Date): Promise<ConfigValue<K>>;
  /** The same, from the loaded cache, for contract methods that must answer synchronously. */
  peek<K extends ConfigKey>(key: K, at: Date): ConfigValue<K>;
  /** The value and the date it took effect, for a record that must be explained years later. */
  getEntry<K extends ConfigKey>(key: K, at: Date): Promise<{ value: ConfigValue<K>; effectiveFrom: Date }>;
  /** Called at start-up and on `config.changed`. */
  refresh(): Promise<void>;
}

const MAX_AGE_MS = 60_000; // covers a missed config.changed message

/** Reads only. Writes go through prompt 12's maker-checker. */
export const createConfig = (db: Db): Config => {
  type Rows = Map<string, { from: number; value: unknown }[]>;
  let rows: Rows | null = null;
  let loadedAt = 0;
  let loading: Promise<void> | null = null;

  const load = async () => {
    const found = await db.primary.select().from(schema.configValues)
      .where(isNotNull(schema.configValues.approvedBy)).orderBy(asc(schema.configValues.effectiveFrom));
    const next: Rows = new Map();
    for (const r of found) {
      const parser = CONFIG_KEYS[r.key as ConfigKey];
      if (!parser) continue;
      const value = parser.safeParse(r.value);
      if (!value.success) throw new Error(`config ${r.key} has a bad value`);
      next.set(r.key, [...(next.get(r.key) ?? []), { from: r.effectiveFrom.getTime(), value: value.data }]);
    }
    rows = next;
    loadedAt = performance.now();
  };
  const entry = <K extends ConfigKey>(key: K, at: Date): { value: ConfigValue<K>; effectiveFrom: Date } => {
    if (!rows) throw new Error('config is not loaded');
    const row = rows.get(key)?.findLast((r) => r.from <= at.getTime());
    if (!row) throw new Error(`config ${key} has no approved value`);
    return { value: row.value as ConfigValue<K>, effectiveFrom: new Date(row.from) };
  };
  const peek = <K extends ConfigKey>(key: K, at: Date): ConfigValue<K> => entry(key, at).value;
  const fresh = async () => { if (!rows || performance.now() - loadedAt > MAX_AGE_MS) await (loading ??= load().finally(() => { loading = null; })); };
  return {
    peek,
    refresh: load,
    async getConfig(key, at) { await fresh(); return peek(key, at); },
    async getEntry(key, at) { await fresh(); return entry(key, at); },
  };
};

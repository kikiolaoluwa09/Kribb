import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import { invalidField } from '../errors/index.js';

/** ?limit=&cursor=&sort= with a fixed list of sorts per endpoint. The first sort is the default. */
export const pageQuery = <const S extends readonly [string, ...string[]]>(sorts: S) => z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(500).optional(),
  sort: z.enum(sorts).default(sorts[0] as never),
});
export const pageOf = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item), next_cursor: z.string().nullable() });

type Value = string | number;
/** A cursor holds the last row's sort value and ID, so rows added meanwhile never shift the next page. */
export const encodeCursor = (sort: string, value: Value, id: string): string => Buffer.from(JSON.stringify([sort, value, id])).toString('base64url');
export const decodeCursor = (sort: string, cursor: string | undefined): { value: Value; id: string } | null => {
  if (cursor === undefined) return null;
  const parsed = z.tuple([z.literal(sort), z.union([z.string(), z.number()]), z.uuid()]).safeParse(safeJson(cursor));
  if (!parsed.success) throw invalidField('cursor', 'invalid');
  return { value: parsed.data[1], id: parsed.data[2] };
};
const safeJson = (cursor: string): unknown => { try { return JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { return null; } };

/** WHERE clause for the rows after a cursor. Order by the same column and ID, in the same direction. */
export const afterCursor = (after: { value: Value; id: string } | null, column: SQLWrapper, id: SQLWrapper, direction: 'asc' | 'desc'): SQL | undefined =>
  after ? (direction === 'asc' ? sql`(${column}, ${id}) > (${after.value}, ${after.id})` : sql`(${column}, ${id}) < (${after.value}, ${after.id})`) : undefined;

/** Fetch limit + 1 rows and pass them here. */
export const toPage = <R, V>(rows: R[], limit: number, sort: string, key: (r: R) => [Value, string], view: (r: R) => V): { data: V[]; next_cursor: string | null } => {
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return { data: shown.map(view), next_cursor: rows.length > limit && last ? encodeCursor(sort, ...key(last)) : null };
};

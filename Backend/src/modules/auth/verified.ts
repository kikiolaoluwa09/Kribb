import { and, desc, eq } from 'drizzle-orm';
import type { CheckKind, CheckView, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { schema } from '../../platform/db/index.js';
import { displayLagosDay, lagosDate } from '../../platform/time/index.js';

export type CheckRow = typeof schema.verificationChecks.$inferSelect;
export interface Subject { type: 'user' | 'listing'; id: Uuid }
const t = schema.verificationChecks;

/** Approved and still in date at `at`. Everything that asks "is this checked?" comes through here. */
export const inForce = (c: Pick<CheckRow, 'status' | 'expiresAt'>, at: Date): boolean => c.status === 'approved' && (!c.expiresAt || c.expiresAt > at);
/** R21, TD10: worked out from the checks each time. There is no stored flag. */
export const verifiedAgent = (rows: readonly CheckRow[], at: Date): boolean => (['identity', 'lasrera'] as const).every((kind) => rows.some((c) => c.kind === kind && inForce(c, at)));

export const readChecks = (ctx: Pick<AppContext, 'db'>) => ({
  all: (subject: Subject, tx?: Tx): Promise<CheckRow[]> =>
    ctx.db.on(tx).select().from(t).where(and(eq(t.subjectType, subject.type), eq(t.subjectId, subject.id))).orderBy(desc(t.createdAt), desc(t.id)),
});

/** Per kind: the check in force, and the newest one when that is a later attempt. An approval past its date reads as expired. */
export const current = (rows: readonly CheckRow[], at: Date): CheckRow[] => {
  const newestFirst = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return [...new Set(newestFirst.map((c) => c.kind))].flatMap((kind) => {
    const of = newestFirst.filter((c) => c.kind === kind);
    const good = of.find((c) => inForce(c, at));
    return good && good !== of[0] ? [good, of[0]!] : [of[0]!];
  }).map((c) => (c.status === 'approved' && !inForce(c, at) ? { ...c, status: 'expired' } : c));
};
export const toCheckView = (c: CheckRow): CheckView => ({ id: c.id, kind: c.kind as CheckKind, status: c.status as CheckView['status'], checkedAt: c.checkedAt, expiresAt: c.expiresAt });

const NAMES: Record<CheckKind, string> = {
  phone: 'Phone number', identity: 'Government ID and selfie', lasrera: 'LASRERA licence', ownership: 'Ownership document',
  utility_bill: 'Utility bill', landlord_id: 'Landlord ID', payout_name: 'Payout account name',
};
const day = (at: Date) => { const date = lagosDate(at); return `${displayLagosDay(date)} ${date.slice(0, 4)}`; };
/** R13: says what was checked and when, never a bare "verified". */
export const checkLabel = (c: Pick<CheckRow, 'kind' | 'status' | 'checkedAt' | 'expiresAt'>): string => {
  const name = NAMES[c.kind as CheckKind];
  if (c.status === 'approved') return `${name} checked on ${day(c.checkedAt!)}`;
  if (c.status === 'expired') return `${name} check expired${c.expiresAt ? ` on ${day(c.expiresAt)}` : ''}`;
  return c.status === 'pending' ? `${name} check in progress` : `${name} check not passed`;
};

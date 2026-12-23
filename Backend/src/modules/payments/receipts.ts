import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Kobo, TermsView, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { newId, references } from '../../platform/ids.js';
import { bps, displayBps, kobo, sum } from '../../platform/money/index.js';
import { renderPdf } from '../../platform/pdf/index.js';
import { magnitude, type User } from './store.js';

const { receipts: r } = schema;
export type Receipt = typeof r.$inferSelect;
export type ReceiptKind = 'payment' | 'refund' | 'pass' | 'payout';
const line = z.object({
  code: z.string(), label: z.string(), amount: z.int().transform((n) => kobo(n)),
  /** Part of the line, not added to it. Only there when the VAT policy says so (Q22). */
  vat_included: z.object({ amount: z.int().transform((n) => kobo(n)), bps: z.int().transform((n) => bps(n)) }).optional(),
});
export type ReceiptLine = z.output<typeof line>;
export const readLines = (stored: unknown): ReceiptLine[] => z.array(line).parse(stored);
const HEADING: Record<ReceiptKind, string> = { payment: 'Payment for a home', refund: 'Refund', pass: 'Pass or plan', payout: 'Payout' };

/** Issued in the transaction that moves the money, once per payment, refund or payout, and never changed. */
export const createReceipts = (ctx: AppContext) => {
  const withVat = (code: string, label: string, amount: Kobo): ReceiptLine => {
    if (code !== 'renter_service_fee' && code !== 'landlord_fee') return { code, label, amount };
    const v = ctx.openPolicies.feeVat.breakdown(magnitude(amount), code, ctx.clock.now());
    return { code, label, amount, ...(v.showOnReceipt && v.vat > 0 ? { vat_included: { amount: v.vat, bps: v.vatBps } } : {}) };
  };
  /** The frozen lines one side pays or is paid. Never worked out again. */
  const linesFor = (terms: TermsView, who: 'renter' | 'landlord' | 'agent'): ReceiptLine[] => {
    const mine = who === 'renter' ? terms.lines.filter((l) => l.payer === 'renter')
      : who === 'agent' ? terms.lines.filter((l) => l.recipient === 'agent').map((l) => ({ ...l, amount: magnitude(l.amount) }))
        : terms.lines.filter((l) => l.recipient === 'landlord' || l.payer === 'landlord');
    return mine.map((l) => withVat(l.code, l.label, l.amount));
  };
  const issue = async (tx: Tx, i: { kind: ReceiptKind; sourceId: Uuid; ownerId: Uuid; lines: ReceiptLine[]; total: Kobo }): Promise<void> => {
    if (sum(i.lines.map((l) => l.amount)) !== i.total) throw new Error('receipt lines must add up to its total');
    await q(tx).insert(r).values({ id: newId(), reference: await references.receipt(tx), ...i, issuedAt: ctx.clock.now() }).onConflictDoNothing();
  };
  const read = async (actor: User, id: Uuid): Promise<Receipt> => {
    const [row] = await ctx.db.primary.select().from(r).where(and(eq(r.id, id), eq(r.ownerId, actor.id)));
    if (!row) throw fail('NOT_FOUND');
    return row;
  };
  const pdf = (row: Receipt): Promise<Buffer> => {
    const lines = readLines(row.lines);
    return renderPdf('receipt', {
      reference: row.reference, issuedAt: row.issuedAt, details: [{ label: 'For', value: HEADING[row.kind as ReceiptKind] }],
      lines: lines.map((l) => ({ label: l.label, amount: l.amount })), total: { label: 'Total', amount: row.total },
      paragraphs: lines.flatMap((l) => (l.vat_included ? [{ text: `${l.label} includes VAT at ${displayBps(l.vat_included.bps)}.` }] : [])),
    });
  };
  const forSource = async (kind: ReceiptKind, sourceIds: Uuid[]): Promise<Map<Uuid, Uuid>> => {
    if (sourceIds.length === 0) return new Map();
    return new Map((await ctx.db.primary.select({ id: r.id, sourceId: r.sourceId }).from(r).where(and(eq(r.kind, kind), inArray(r.sourceId, sourceIds)))).map((x) => [x.sourceId, x.id]));
  };
  return { linesFor, issue, read, pdf, forSource };
};
export type Receipts = ReturnType<typeof createReceipts>;

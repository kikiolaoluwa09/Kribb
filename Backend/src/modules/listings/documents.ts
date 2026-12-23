import { and, desc, eq, isNull } from 'drizzle-orm';
import type { CheckKind, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { invalidField } from '../../platform/errors/index.js';
import { displayLagosDay, lagosDate } from '../../platform/time/index.js';
import { DOCUMENT } from './media.js';
import { isPublished, type Listing, type Store, type User } from './store.js';
import { addressHash } from './text.js';

export const DOCUMENT_KINDS = ['ownership', 'landlord_id', 'utility_bill'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];
export const CHECK_CODES = ['identity', ...DOCUMENT_KINDS] as const;
export type CheckCode = (typeof CHECK_CODES)[number];
export const DOCUMENT_STATES = ['missing', 'scanning', 'unreadable', 'wrong_address', 'too_old', 'in_review', 'approved', 'refused'] as const;
export interface DocumentState { kind: DocumentKind; state: (typeof DOCUMENT_STATES)[number]; checkId: Uuid | null; mediaId: Uuid | null; issuedOn: string | null }
export interface CheckLabel { kind: CheckCode; label: string; checked_at: string }
const d = schema.listingDocuments;
const l = schema.listings;
const BILL_MONTHS = 3;

/** The same day of the month, `n` months earlier, or that month's last day. */
export const monthsBefore = (date: string, n: number): string => {
  const [y, month, day] = date.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, month - n, 0)).getUTCDate();
  return new Date(Date.UTC(y, month - 1 - n, Math.min(day, last))).toISOString().slice(0, 10);
};
const NAMES: Record<CheckCode, string> = { identity: 'Landlord’s government ID and selfie', ownership: 'Ownership document', landlord_id: 'Landlord ID', utility_bill: 'Utility bill' };

export const createDocuments = (ctx: AppContext, store: Store) => {
  const today = () => lagosDate(ctx.clock.now());
  const newest = async (listingId: Uuid, kind: DocumentKind, tx?: Tx) =>
    (await ctx.db.on(tx).select().from(d).where(and(eq(d.listingId, listingId), eq(d.kind, kind))).orderBy(desc(d.createdAt), desc(d.mediaId)).limit(1))[0] ?? null;

  /** Where each of the three documents stands, for the address the listing has now. */
  const states = async (row: Listing, tx?: Tx): Promise<DocumentState[]> => {
    const checks = await ctx.ports.verification.listChecks({ type: 'listing', id: row.id });
    const out: DocumentState[] = [];
    for (const kind of DOCUMENT_KINDS) {
      const doc = await newest(row.id, kind, tx);
      const check = checks.find((c) => c.id === doc?.checkId);
      const moved = kind !== 'landlord_id' && (!row.addressLine || !row.areaId || !doc?.addressHash.equals(addressHash(row.addressLine, row.areaId)));
      const state: DocumentState['state'] = !doc ? 'missing' : doc.rejectReason ? 'unreadable' : moved ? 'wrong_address' : !doc.checkId ? 'scanning'
        : check?.status === 'approved' ? 'approved' : check?.status === 'pending' ? 'in_review' : 'refused';
      // Its age matters when it is handed in, not months after it was approved.
      const old = kind === 'utility_bill' && state === 'in_review' && doc?.issuedOn != null && doc.issuedOn < monthsBefore(today(), BILL_MONTHS);
      out.push({ kind, state: old ? 'too_old' : state, checkId: doc?.checkId ?? null, mediaId: doc?.mediaId ?? null, issuedOn: doc?.issuedOn ?? null });
    }
    return out;
  };

  const add = async (tx: Tx, actor: User, listingId: Uuid, b: { kind: DocumentKind; media_id: Uuid; issued_on?: string | undefined }): Promise<Listing> => {
    const row = await store.lock(tx, listingId);
    await store.authorize(actor, row, 'listing.edit_core', tx);
    if (!row.addressLine || !row.areaId) throw invalidField('address_line', 'add_the_address_first');
    if (b.kind === 'utility_bill') {
      if (!b.issued_on) throw invalidField('issued_on', 'required');
      if (b.issued_on < monthsBefore(today(), BILL_MONTHS)) throw invalidField('issued_on', 'older_than_3_months');
    }
    if (b.issued_on && b.issued_on > today()) throw invalidField('issued_on', 'in_the_future');
    const [used] = await q(tx).select({ id: d.listingId }).from(d).where(eq(d.mediaId, b.media_id));
    if (used) throw invalidField('media_id', 'already_used');
    await ctx.uploads.complete({ owner: actor.id, media_id: b.media_id, purpose: DOCUMENT }, tx);
    await q(tx).insert(d).values({ mediaId: b.media_id, listingId, kind: b.kind, issuedOn: b.issued_on ?? null, addressHash: addressHash(row.addressLine, row.areaId), createdAt: ctx.clock.now() });
    await ctx.audit(tx, { actor, action: 'listing.document_added', entity: { type: 'listing', id: listingId }, after: { kind: b.kind } });
    if (row.status === 'live' || row.status === 'paused' || (row.status === 'in_review' && row.approvedAt)) return store.sendForReview(tx, row, actor, 'documents_changed');
    if (!['draft', 'in_review', 'changes_requested'].includes(row.status)) return store.move(tx, row, 'in_review', { actor }); // refuses, with the state
    return row;
  };

  /** From `media.ready`: a clean file goes to the reviewers. */
  const scanned = (mediaId: Uuid, ready: boolean, reason: string | null) => ctx.db.tx(async (tx) => {
    const [found] = await q(tx).select().from(d).where(eq(d.mediaId, mediaId));
    if (!found) return;
    await store.lock(tx, found.listingId);
    const latest = await newest(found.listingId, found.kind as DocumentKind, tx);
    if (latest?.mediaId !== mediaId || latest.checkId || latest.rejectReason) return; // replaced meanwhile, or done already
    ctx.telemetry.media.inc({ kind: 'document', result: ready ? 'ready' : (reason ?? 'failed') });
    if (!ready) { await q(tx).update(d).set({ rejectReason: reason ?? 'unreadable' }).where(eq(d.mediaId, mediaId)); return; }
    const checkId = await ctx.ports.verification.submitDocument({ subject: { type: 'listing', id: found.listingId }, kind: found.kind as DocumentKind, documentKey: await ctx.uploads.readyKey(mediaId, tx), details: { media_id: mediaId, ...(found.issuedOn ? { issued_on: found.issuedOn } : {}) } }, tx);
    await q(tx).update(d).set({ checkId }).where(eq(d.mediaId, mediaId));
  });

  // ── What renters see ────────────────────────────────────────
  /** R13: what was checked and when. Never the document, its issue date or who checked it. */
  const labels = async (row: Listing): Promise<CheckLabel[]> => {
    const now = ctx.clock.now();
    const [own, docs] = await Promise.all([ctx.ports.verification.listChecks({ type: 'user', id: row.ownerId }), ctx.ports.verification.listChecks({ type: 'listing', id: row.id })]);
    return [...own.filter((c) => c.kind === 'identity'), ...docs].filter((c) => c.status === 'approved' && c.checkedAt && (!c.expiresAt || c.expiresAt > now) && row.checks.includes(c.kind)).map((c) => {
      const date = lagosDate(c.checkedAt!);
      return { kind: c.kind as CheckCode, label: `${NAMES[c.kind as CheckCode]} checked on ${displayLagosDay(date)} ${date.slice(0, 4)}`, checked_at: c.checkedAt!.toISOString() };
    });
  };
  /** Copies which checks are in force onto the listing, for search filters and cards. */
  const refresh = async (listingId: Uuid): Promise<void> => {
    await ctx.db.tx(async (tx) => {
      const [found] = await q(tx).select().from(l).where(and(eq(l.id, listingId), isNull(l.deletedAt))).for('update');
      if (!found) return;
      const next = await current(found, tx);
      if (next.join() === [...found.checks].sort().join()) return;
      const [row] = await q(tx).update(l).set({ checks: next }).where(eq(l.id, listingId)).returning();
      if (isPublished(row!.status)) await store.snapshot(tx, row!);
    });
  };
  const current = async (row: Listing, tx?: Tx): Promise<CheckCode[]> => {
    const identity = await ctx.ports.verification.isApproved({ type: 'user', id: row.ownerId }, 'identity', ctx.clock.now());
    const docs = (await states(row, tx)).filter((s) => s.state === 'approved').map((s) => s.kind);
    return ([...(identity ? ['identity' as const] : []), ...docs] satisfies CheckKind[]).sort();
  };
  const refreshOwner = async (ownerId: Uuid): Promise<void> => {
    for (const { id } of await ctx.db.primary.select({ id: l.id }).from(l).where(and(eq(l.ownerId, ownerId), isNull(l.deletedAt)))) await refresh(id);
  };
  return { states, add, scanned, labels, refresh, refreshOwner, current };
};
export type Documents = ReturnType<typeof createDocuments>;

import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { afterCursor, decodeCursor } from '../../platform/http/pagination.js';
import { assertVersion } from '../../platform/http/request.js';
import { newId } from '../../platform/ids.js';
import type { Documents } from './documents.js';
import { type Listing, type Staff, type Store } from './store.js';

const { listings: l, listingReports: r, areas } = schema;
export const CHANGE_REASONS = ['photos_unclear', 'photos_do_not_match', 'description_misleading', 'price_unclear', 'address_unclear', 'document_problem', 'other'] as const;
export const REJECT_REASONS = ['not_the_owner', 'suspected_scam', 'duplicate', 'outside_lagos', 'not_a_home', 'breaks_rules'] as const;
export const REPORT_REASONS = ['scam', 'not_available', 'wrong_details', 'asked_to_pay_outside', 'offensive', 'other'] as const;
export const REPORT_STATUSES = ['open', 'actioned', 'dismissed'] as const;

export const createReview = (ctx: AppContext, store: Store, documents: Documents) => {
  const authorize = (staff: Staff, id: Uuid | null, ip: string, action: 'listing.review' | 'listing.view_for_review' = 'listing.review') =>
    ctx.authorize(staff, action, { context: { accountStatus: 'active' }, entity: { type: 'listing', id }, ip });

  const queue = (o: { limit: number; cursor?: string | undefined }) => {
    const after = decodeCursor('review_due_at', o.cursor);
    return ctx.db.primary.select({ row: l, area: areas.name }).from(l).leftJoin(areas, eq(areas.id, l.areaId))
      .where(and(sql`${l.status} = 'in_review' AND ${l.approvedAt} IS NULL`, isNull(l.deletedAt), afterCursor(after, l.reviewDueAt, l.id, 'asc'))).orderBy(asc(l.reviewDueAt), asc(l.id)).limit(o.limit + 1);
  };
  const reports = (o: { limit: number; cursor?: string | undefined; status: string }) => {
    const after = decodeCursor('created_at', o.cursor);
    return ctx.db.primary.select({ report: r, title: l.title, listingStatus: l.status, pauseReason: l.pauseReason }).from(r).innerJoin(l, eq(l.id, r.listingId))
      .where(and(eq(r.status, o.status), afterCursor(after, r.createdAt, r.id, 'asc'))).orderBy(asc(r.createdAt), asc(r.id)).limit(o.limit + 1);
  };
  const closeReports = async (tx: Tx, staff: Staff, id: Uuid, status: 'actioned' | 'dismissed'): Promise<number> =>
    (await q(tx).update(r).set({ status, handledBy: staff.id, handledAt: ctx.clock.now() }).where(and(eq(r.listingId, id), eq(r.status, 'open'))).returning({ id: r.id })).length;

  /** Puts a listing live, or clears a report that led nowhere. The reviewer names the version they looked at. */
  const approve = async (tx: Tx, staff: Staff, id: Uuid, expected: number): Promise<Listing> => {
    const [row] = await store.lockToGoLive(tx, [id]);
    if (!row) throw fail('NOT_FOUND');
    assertVersion(expected, row.version);
    if (row.pauseReason === 'report') return clearReport(tx, staff, row);
    if (row.status !== 'in_review' || row.approvedAt) throw fail('STATE_CHANGED', { current_state: row.status });
    await store.assertPhotos(row, (await store.photos(id, tx)).filter((p) => p.status === 'ready').length);
    const waiting = (await documents.states(row, tx)).filter((s) => s.state !== 'approved').map((s) => [`documents.${s.kind}`, s.state]);
    if (!(await ctx.ports.verification.isApproved({ type: 'user', id: row.ownerId }, 'identity', ctx.clock.now()))) waiting.push(['identity', 'not_approved']);
    if (waiting.length > 0) throw fail('VALIDATION_FAILED', { fields: Object.fromEntries(waiting) });
    const { row: next, result } = await store.goLive(tx, row, { actor: staff, fresh: true, overLimit: 'pause', reason: 'approved', set: { approvedAt: ctx.clock.now(), checks: await documents.current(row, tx) } });
    if (result === 'waiting') await ctx.audit(tx, { actor: staff, action: 'listing.approved', entity: { type: 'listing', id }, after: { status: next.status, waiting_for_agent: true } });
    await ctx.emit(tx, { type: 'listing.approved', aggregate: 'listing', aggregateId: id, audience: [row.ownerId], payload: { listing_id: id, waiting_for_agent: result === 'waiting' } });
    return next;
  };
  const clearReport = async (tx: Tx, staff: Staff, row: Listing): Promise<Listing> => {
    await closeReports(tx, staff, row.id, 'dismissed');
    if (row.status === 'paused') return (await store.goLive(tx, row, { actor: staff, fresh: false, overLimit: 'pause', reason: 'report_cleared' })).row;
    return flag(tx, staff, row, null, 'report_cleared');
  };
  /** A held home can't leave its deal here, so the report is marked on it. The event tells the deal module, and a released hold pauses it (G-71). */
  const flag = async (tx: Tx, staff: Staff, row: Listing, pauseReason: 'report' | null, reason: string, note?: string): Promise<Listing> => {
    const next = await store.save(tx, row, { pauseReason });
    await ctx.audit(tx, { actor: staff, action: `listing.${pauseReason ? 'reported_while_held' : 'report_cleared'}`, entity: { type: 'listing', id: row.id }, before: { status: row.status }, after: { status: row.status, pause_reason: pauseReason }, ...(note ? { reason: note } : {}) });
    await ctx.emit(tx, { type: 'listing.status_changed', aggregate: 'listing', aggregateId: row.id, audience: store.audienceOf(row), payload: { listing_id: row.id, from: row.status, to: row.status, reason } });
    ctx.telemetry.listingTransitions.inc({ to: row.status, reason });
    return next;
  };

  const requestChanges = async (tx: Tx, staff: Staff, id: Uuid, b: { reasons: string[]; note?: string | undefined }): Promise<Listing> => {
    const row = await store.lock(tx, id);
    if (row.status !== 'in_review') throw fail('STATE_CHANGED', { current_state: row.status });
    const next = await store.move(tx, row, 'changes_requested', { actor: staff, reason: b.reasons.join(', '), note: b.note, set: { reviewReasons: b.reasons, reviewNote: b.note ?? null, approvedAt: null } });
    await ctx.emit(tx, { type: 'listing.changes_requested', aggregate: 'listing', aggregateId: id, audience: [row.ownerId], payload: { listing_id: id, reasons: b.reasons } });
    return next;
  };
  const reject = async (tx: Tx, staff: Staff, id: Uuid, b: { reason: string; note?: string | undefined }): Promise<Listing> => {
    const row = await store.lock(tx, id);
    const next = await store.move(tx, row, 'rejected', { actor: staff, reason: b.reason, note: b.note, set: { reviewReasons: [b.reason], reviewNote: b.note ?? null, approvedAt: null } });
    await closeReports(tx, staff, id, 'actioned');
    return next;
  };
  /** E21: at once, with no second opinion needed. */
  const pause = async (tx: Tx, staff: Staff, id: Uuid, b: { note?: string | undefined }): Promise<Listing> => {
    const row = await store.lock(tx, id);
    if (row.status !== 'live' && row.status !== 'on_hold' && row.status !== 'unavailable') throw fail('STATE_CHANGED', { current_state: row.status });
    if (row.pauseReason === 'report') throw fail('STATE_CHANGED', { current_state: row.status, pause_reason: 'report' });
    await closeReports(tx, staff, id, 'actioned');
    if (row.status !== 'live') return flag(tx, staff, row, 'report', 'report', b.note);
    return store.move(tx, row, 'paused', { actor: staff, reason: 'report', note: b.note, set: { pauseReason: 'report' } });
  };
  const dismissReports = async (tx: Tx, staff: Staff, id: Uuid): Promise<number> => {
    await store.lock(tx, id);
    const closed = await closeReports(tx, staff, id, 'dismissed');
    if (closed === 0) throw fail('STATE_CHANGED', { open_reports: 0 });
    await ctx.audit(tx, { actor: staff, action: 'listing.reports_dismissed', entity: { type: 'listing', id }, after: { count: closed } });
    return closed;
  };

  /** One open report per renter and home; reporting again returns the first. The caller checked that the renter can see it. */
  const report = async (tx: Tx, renterId: Uuid, listingId: Uuid, b: { reason: (typeof REPORT_REASONS)[number]; details?: string | undefined }): Promise<Uuid> => {
    const id = newId();
    const rows = await q(tx).insert(r).values({ id, listingId, reporterId: renterId, reason: b.reason, details: b.details ?? null, status: 'open', createdAt: ctx.clock.now() }).onConflictDoNothing().returning({ id: r.id });
    if (rows.length === 0) {
      const [first] = await q(tx).select({ id: r.id }).from(r).where(and(eq(r.listingId, listingId), eq(r.reporterId, renterId), eq(r.status, 'open')));
      if (!first) throw invalidField('reason', 'try_again');
      return first.id;
    }
    ctx.telemetry.listingReports.inc({ reason: b.reason });
    await ctx.emit(tx, { type: 'listing.reported', aggregate: 'listing', aggregateId: listingId, payload: { listing_id: listingId, report_id: id, reason: b.reason } });
    return id;
  };
  const countOverdue = async (): Promise<void> => {
    const [n] = await ctx.db.primary.select({ n: sql<number>`count(*)::int` }).from(l).where(sql`${l.status} = 'in_review' AND ${l.approvedAt} IS NULL AND ${l.reviewDueAt} < ${ctx.clock.now().toISOString()}::timestamptz`);
    ctx.telemetry.listingReviewsOverdue.set(n!.n);
  };
  return { authorize, queue, reports, approve, requestChanges, reject, pause, dismissReports, report, countOverdue };
};
export type Review = ReturnType<typeof createReview>;

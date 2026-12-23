import { and, asc, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import type { CheckKind, Tx, Uuid, VerificationPort } from '../../contracts/index.js';
import type { IdentityResult } from '../../contracts/adapters.js';
import type { Actor } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { afterCursor, decodeCursor } from '../../platform/http/pagination.js';
import { addDays, addHours, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import { ProviderError } from '../../adapters/guard.js';
import { current, inForce, readChecks, toCheckView, verifiedAgent, type CheckRow, type Subject } from './verified.js';

export const LICENCE_DOCUMENT = 'lasrera_document';
/** Decided by a listing reviewer. The others are decided by a code, a provider or the payout module. */
export const REVIEWED = ['lasrera', 'ownership', 'utility_bill', 'landlord_id'] as const satisfies readonly CheckKind[];
export const REJECT_REASONS = ['licence_not_found', 'licence_expired', 'name_mismatch', 'document_unreadable', 'wrong_document', 'not_accepted'] as const;
export const ID_TYPES = ['nin', 'passport'] as const;
type IdType = (typeof ID_TYPES)[number];
const EXPIRY_NOTICE_DAYS = 30;
const IDENTITY_STARTS_PER_DAY = 5;
const BATCH = 200;
const t = schema.verificationChecks;
const u = schema.users;

/** Every part of the name on the profile must be on the document. Order, accents and extra middle names don't matter. */
export const namesMatch = (first: string, last: string, legal: string): boolean => {
  const parts = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  const onDocument = new Set(parts(legal));
  const wanted = [parts(first), parts(last)];
  return wanted.every((w) => w.length > 0) && wanted.flat().every((w) => onDocument.has(w));
};

export const createChecks = (ctx: AppContext) => {
  const read = readChecks(ctx);
  const lockUser = async (tx: Tx, id: Uuid) => (await q(tx).select().from(u).where(eq(u.id, id)).for('update'))[0];
  const changed = async (tx: Tx, c: CheckRow) => {
    ctx.telemetry.verifications.inc({ kind: c.kind, status: c.status });
    await ctx.emit(tx, {
      type: 'verification.updated', aggregate: 'verification', aggregateId: c.id, ...(c.subjectType === 'user' ? { audience: [c.subjectId] } : {}),
      payload: { check_id: c.id, subject_type: c.subjectType as Subject['type'], subject_id: c.subjectId, kind: c.kind, status: c.status as 'pending', reason: c.failureReason },
    });
  };
  /** Changes a check, and announces the badge if that turned it on or off. The badge itself is never stored (R21). */
  const change = async (tx: Tx, id: Uuid, set: Partial<typeof t.$inferInsert>, from: string): Promise<CheckRow | null> => {
    const [row] = await q(tx).select().from(t).where(eq(t.id, id));
    if (!row) return null;
    const person = row.subjectType === 'user';
    if (person) await lockUser(tx, row.subjectId);
    const mine = () => (person ? read.all({ type: 'user', id: row.subjectId }, tx) : Promise.resolve([]));
    // What was last announced: an approval counts until the expiry job has marked it, even if its date has just passed.
    const announced = verifiedAgent((await mine()).map((c) => ({ ...c, expiresAt: null })), ctx.clock.now());
    const [next] = await q(tx).update(t).set(set).where(and(eq(t.id, id), eq(t.status, from))).returning();
    if (!next) return null;
    await changed(tx, next);
    const active = verifiedAgent(await mine(), ctx.clock.now());
    if (person && active !== announced) await ctx.emit(tx, { type: 'user.badge_changed', aggregate: 'user', aggregateId: row.subjectId, audience: [row.subjectId], payload: { user_id: row.subjectId, badge: 'verified_agent', active } });
    return next;
  };
  /** One open attempt per kind. A new one closes the last. */
  const replacePending = async (tx: Tx, subject: Subject, kind: CheckKind) => {
    await q(tx).update(t).set({ status: 'failed', failureReason: 'replaced', checkedAt: ctx.clock.now() })
      .where(and(eq(t.subjectType, subject.type), eq(t.subjectId, subject.id), eq(t.kind, kind), eq(t.status, 'pending')));
  };
  const open = async (tx: Tx, subject: Subject, v: { kind: CheckKind; method?: string; documentKey?: string | null; details?: Record<string, unknown> }): Promise<CheckRow> => {
    if (subject.type === 'user') await lockUser(tx, subject.id);
    await replacePending(tx, subject, v.kind);
    const [row] = await q(tx).insert(t).values({ id: newId(), subjectType: subject.type, subjectId: subject.id, status: 'pending', createdAt: ctx.clock.now(), ...v }).returning();
    await changed(tx, row!);
    return row!;
  };

  // ── Identity ────────────────────────────────────────────────
  const providerSession = (user: typeof u.$inferSelect, idType: IdType) => ctx.adapters.identity.startSession({ userId: user.id, idType, firstName: user.firstName, lastName: user.lastName });
  const startIdentity = async (userId: Uuid, idType: IdType): Promise<{ check: CheckRow; sessionToken: string | null }> => {
    const now = ctx.clock.now();
    const subject = { type: 'user', id: userId } as const;
    const { check, user } = await ctx.db.tx(async (tx) => {
      const user = (await lockUser(tx, userId))!;
      const mine = (await read.all(subject, tx)).filter((c) => c.kind === 'identity');
      if (mine.some((c) => inForce(c, now) && (!c.expiresAt || c.expiresAt > addDays(now, EXPIRY_NOTICE_DAYS)))) throw fail('STATE_CHANGED'); // already checked
      const queued = mine.find((c) => c.status === 'pending' && !c.providerRef);
      if (queued) return { user, check: (await q(tx).update(t).set({ method: idType }).where(eq(t.id, queued.id)).returning())[0]! };
      const today = mine.filter((c) => c.createdAt > addHours(now, -24));
      if (today.length >= IDENTITY_STARTS_PER_DAY) throw fail('RATE_LIMITED', { retry_after: Math.ceil((addHours(today.at(-1)!.createdAt, 24).getTime() - now.getTime()) / 1000) });
      return { user, check: await open(tx, subject, { kind: 'identity', method: idType }) };
    });
    let started: { ref: string; sessionToken: string };
    try {
      started = await providerSession(user, idType);
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      // Down. The check stays pending and a job watches for the provider to come back.
      await ctx.db.tx((tx) => ctx.emit(tx, { type: 'verification.start_queued', aggregate: 'verification', aggregateId: check.id, payload: { check_id: check.id } }));
      return { check, sessionToken: null };
    }
    const saved = await ctx.db.primary.update(t).set({ providerRef: started.ref }).where(and(eq(t.id, check.id), eq(t.status, 'pending'), isNull(t.providerRef))).returning();
    if (!saved[0]) throw fail('STATE_CHANGED'); // a second start finished first; its session is the live one
    return { check: saved[0], sessionToken: started.sessionToken };
  };

  /** Throws while the provider is still down, so the queue tries again later. */
  const watchProvider = async (checkId: Uuid): Promise<void> => {
    const [check] = await ctx.db.primary.select().from(t).where(eq(t.id, checkId));
    if (check?.status !== 'pending' || check.providerRef) return;
    // Session tokens are short-lived, so this one is dropped and the app asks for its own.
    const [user] = await ctx.db.primary.select().from(u).where(eq(u.id, check.subjectId));
    if (user?.status !== 'active') return;
    await providerSession(user, check.method as IdType);
    await ctx.db.tx((tx) => ctx.emit(tx, { type: 'verification.ready_to_start', aggregate: 'verification', aggregateId: checkId, audience: [check.subjectId], payload: { check_id: checkId, user_id: check.subjectId } }));
  };

  /** What we keep of the provider's answer: outcome, method, dates and reference. The name is compared, then dropped. */
  const verdict = (r: IdentityResult, user: typeof u.$inferSelect): Partial<typeof t.$inferInsert> => {
    const done = { ...(r.method ? { method: r.method } : {}), checkedAt: ctx.clock.now() };
    if (r.status === 'failed') return { ...done, status: 'failed', failureReason: r.reason ?? 'not_accepted' };
    if (!r.legalName || !namesMatch(user.firstName, user.lastName, r.legalName)) return { ...done, status: 'failed', failureReason: 'name_mismatch' };
    return { ...done, status: 'approved', failureReason: null, expiresAt: r.expiresOn ? lagosDayAt(r.expiresOn, 1) : null };
  };
  const settleIdentity = async (ref: string): Promise<void> => {
    const [check] = await ctx.db.primary.select().from(t).where(and(eq(t.providerRef, ref), eq(t.kind, 'identity'), eq(t.status, 'pending')));
    if (!check) return; // not ours, replaced, or already settled by an earlier callback
    const result = await ctx.adapters.identity.getResult(ref);
    if (result.status === 'pending') return;
    await ctx.db.tx(async (tx) => {
      const user = await lockUser(tx, check.subjectId);
      const settled = user && (await change(tx, check.id, verdict(result, user), 'pending'));
      if (settled) await ctx.audit(tx, { actor: { type: 'system', job: 'verifications.identity' }, action: `verification.${settled.status}`, entity: { type: 'verification', id: check.id }, ...(settled.failureReason ? { reason: settled.failureReason } : {}) });
    });
  };

  // ── LASRERA and documents ───────────────────────────────────
  const submitLicence = async (tx: Tx, userId: Uuid, i: { licenceNumber: string; expiresOn: string; mediaId: Uuid }): Promise<CheckRow> => {
    if (i.expiresOn < lagosDate(ctx.clock.now())) throw invalidField('licence_expires_on', 'in_the_past');
    await ctx.uploads.complete({ owner: userId, media_id: i.mediaId, purpose: LICENCE_DOCUMENT }, tx);
    // Normally null until the scan finishes and documentScanned() fills it in.
    const documentKey = await ctx.uploads.readyKey(i.mediaId, tx).catch((e: unknown) => { if (e instanceof AppError) return null; throw e; });
    return open(tx, { type: 'user', id: userId }, { kind: 'lasrera', documentKey, details: { licence_number: i.licenceNumber, licence_expires_on: i.expiresOn, media_id: i.mediaId } });
  };
  const documentScanned = async (owner: Uuid, mediaId: Uuid, ok: boolean): Promise<void> => {
    const waiting = (await read.all({ type: 'user', id: owner })).find((c) => c.kind === 'lasrera' && c.status === 'pending' && (c.details as { media_id?: string }).media_id === mediaId);
    if (!waiting) return;
    if (ok) await ctx.db.primary.update(t).set({ documentKey: await ctx.uploads.readyKey(mediaId) }).where(eq(t.id, waiting.id));
    else await ctx.db.tx((tx) => change(tx, waiting.id, { status: 'failed', failureReason: 'document_unreadable', checkedAt: ctx.clock.now() }, 'pending'));
  };

  const queue = (o: { kind?: (typeof REVIEWED)[number] | undefined; status: string; limit: number; cursor?: string | undefined }) => {
    const after = decodeCursor('created_at', o.cursor);
    return ctx.db.primary.select().from(t).where(and(eq(t.status, o.status), inArray(t.kind, o.kind ? [o.kind] : [...REVIEWED]), afterCursor(after, t.createdAt, t.id, 'asc'))).orderBy(asc(t.createdAt), asc(t.id)).limit(o.limit + 1);
  };
  const forReview = async (id: Uuid, tx?: Tx): Promise<CheckRow> => {
    const [row] = await ctx.db.on(tx).select().from(t).where(and(eq(t.id, id), inArray(t.kind, [...REVIEWED])));
    if (!row) throw fail('NOT_FOUND');
    return row;
  };
  const decide = async (tx: Tx, staff: Extract<Actor, { type: 'staff' }>, id: Uuid, d: { approve: true; expiresOn?: string | undefined } | { approve: false; reason: (typeof REJECT_REASONS)[number] }, ip: string): Promise<CheckRow> => {
    const row = await forReview(id, tx);
    if (row.status !== 'pending') throw fail('STATE_CHANGED');
    const now = ctx.clock.now();
    const by = { checkedAt: now, reviewedBy: staff.id, method: 'staff_review' };
    let set: Partial<typeof t.$inferInsert> = { ...by, status: 'failed', failureReason: d.approve ? null : d.reason };
    if (d.approve) {
      if (!row.documentKey) throw invalidField('document', 'not_scanned_yet');
      const expiresOn = d.expiresOn ?? (row.details as { licence_expires_on?: string }).licence_expires_on;
      if (row.kind === 'lasrera' && !expiresOn) throw invalidField('expires_on', 'required');
      if (expiresOn && expiresOn < lagosDate(now)) throw invalidField('expires_on', 'in_the_past');
      set = { ...by, status: 'approved', failureReason: null, expiresAt: expiresOn ? lagosDayAt(expiresOn, 1) : null }; // good to the end of that day in Lagos
    }
    const next = await change(tx, id, set, 'pending');
    if (!next) throw fail('STATE_CHANGED');
    await ctx.audit(tx, {
      actor: staff, action: `verification.${next.status}`, entity: { type: 'verification', id }, before: { status: 'pending' }, after: { status: next.status, kind: next.kind, expires_at: next.expiresAt?.toISOString() ?? null },
      ...(next.failureReason ? { reason: next.failureReason } : {}), ip,
    });
    return next;
  };

  // ── Daily job ───────────────────────────────────────────────
  const expire = async (): Promise<void> => {
    const now = ctx.clock.now();
    for (;;) {
      const due = await ctx.db.primary.select({ id: t.id }).from(t).where(and(eq(t.status, 'approved'), lte(t.expiresAt, now))).orderBy(asc(t.expiresAt)).limit(BATCH);
      for (const { id } of due) {
        await ctx.db.tx(async (tx) => {
          if (await change(tx, id, { status: 'expired' }, 'approved')) await ctx.audit(tx, { actor: { type: 'system', job: 'lasrera.expiry' }, action: 'verification.expired', entity: { type: 'verification', id } });
        });
      }
      if (due.length < BATCH) break;
    }
    const soon = and(eq(t.status, 'approved'), eq(t.subjectType, 'user'), inArray(t.kind, ['lasrera', 'identity']), isNull(t.warnedAt), gt(t.expiresAt, now), lte(t.expiresAt, addDays(now, EXPIRY_NOTICE_DAYS)));
    for (;;) {
      const batch = await ctx.db.primary.select().from(t).where(soon).orderBy(asc(t.expiresAt)).limit(BATCH);
      for (const c of batch) {
        await ctx.db.tx(async (tx) => {
          const [mine] = await q(tx).update(t).set({ warnedAt: now }).where(and(eq(t.id, c.id), isNull(t.warnedAt))).returning();
          const renewed = (await read.all({ type: 'user', id: c.subjectId }, tx)).some((o) => o.kind === c.kind && inForce(o, now) && (!o.expiresAt || o.expiresAt > c.expiresAt!));
          if (!mine || renewed) return;
          await ctx.emit(tx, { type: 'verification.expiring', aggregate: 'verification', aggregateId: c.id, audience: [c.subjectId], payload: { check_id: c.id, user_id: c.subjectId, kind: c.kind, expires_on: lagosDate(addDays(c.expiresAt!, -1)) } });
        });
      }
      if (batch.length < BATCH) break;
    }
  };

  const port: VerificationPort = {
    listChecks: async (subject) => current(await read.all(subject), ctx.clock.now()).map(toCheckView),
    isApproved: async (subject, kind, at) => (await read.all(subject)).some((c) => c.kind === kind && inForce(c, at)),
    isVerifiedAgent: async (userId, at) => verifiedAgent(await read.all({ type: 'user', id: userId }), at),
    submitDocument: async (i, tx) => (await open(tx, i.subject, { kind: i.kind, documentKey: i.documentKey, details: i.details ?? {} })).id,
  };
  return { startIdentity, watchProvider, settleIdentity, submitLicence, documentScanned, queue, forReview, decide, expire, port, own: async (userId: Uuid) => current(await read.all({ type: 'user', id: userId }), ctx.clock.now()) };
};
export type Checks = ReturnType<typeof createChecks>;

import { randomBytes } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { Actor, IdentityPort, Role, StaffRole, Tx, UserSummary, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { maskPhone } from '../../platform/crypto/index.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addDays } from '../../platform/time/index.js';
import type { Challenge } from './otp.js';
import type { Sessions } from './sessions.js';
import { inForce, readChecks } from './verified.js';

export type UserRow = typeof schema.users.$inferSelect;
const u = schema.users;
const c = schema.verificationChecks;
const su = schema.staffUsers;
export const OPEN_CHANGES = ['code_pending', 'selfie_pending', 'manual_review'];
/** A sign-in stays reportable for this long. */
const REPORT_DAYS = 7;

export const createAccounts = (ctx: AppContext, sessions: Sessions) => {
  const checks = readChecks(ctx);
  const byId = async (id: Uuid, tx?: Tx): Promise<UserRow | null> => (await ctx.db.on(tx).select().from(u).where(eq(u.id, id)))[0] ?? null;
  const byHash = async (hash: Buffer, tx?: Tx): Promise<UserRow | null> => (await ctx.db.on(tx).select().from(u).where(eq(u.phoneHash, hash)))[0] ?? null;
  const must = async (id: Uuid, tx?: Tx) => { const row = await byId(id, tx); if (!row) throw fail('NOT_FOUND'); return row; };

  /** A code entered correctly is itself a check of the number, dated now. One row per person, moved forward each time. */
  const phoneChecked = async (tx: Tx, userId: Uuid): Promise<void> => {
    const now = ctx.clock.now();
    const moved = await q(tx).update(c).set({ checkedAt: now }).where(and(eq(c.subjectType, 'user'), eq(c.subjectId, userId), eq(c.kind, 'phone'), eq(c.status, 'approved'))).returning({ id: c.id });
    if (moved.length === 0) await q(tx).insert(c).values({ id: newId(), subjectType: 'user', subjectId: userId, kind: 'phone', status: 'approved', method: 'one_time_code', checkedAt: now, createdAt: now });
  };

  /** Stops sign-in and ends every session and unfinished number change. True if the account was open until now. */
  const lock = async (tx: Tx, userId: Uuid, reason: string, actor: Actor): Promise<boolean> => {
    // A suspended account stays suspended: that is already stricter, and lifting the lock mustn't lift the suspension.
    const locked = await q(tx).update(u).set({ status: 'locked' }).where(and(eq(u.id, userId), eq(u.status, 'active'))).returning({ id: u.id });
    await sessions.revokeAll(userId, tx);
    await q(tx).update(schema.numberChanges).set({ status: 'failed', failureReason: 'account_locked', completedAt: ctx.clock.now() })
      .where(and(eq(schema.numberChanges.userId, userId), inArray(schema.numberChanges.status, OPEN_CHANGES)));
    if (locked.length > 0) await ctx.audit(tx, { actor, action: 'user.locked', entity: { type: 'user', id: userId }, reason });
    return locked.length > 0;
  };

  /**
   * "This wasn't me". Whoever asks for a code is given its challenge ID, so the ID alone proves nothing: a stranger could
   * ask for a code to your number and lock you out. It counts only if that challenge led to a sign-in or number change,
   * or if `proved` says the caller also has the code from the message.
   */
  const reportNotMe = async (tx: Tx, challenge: Challenge, proved: boolean): Promise<void> => {
    const cutoff = addDays(ctx.clock.now(), -REPORT_DAYS);
    const used = challenge.usedAt !== null && challenge.usedAt > cutoff && challenge.userId !== null;
    const userId = used ? challenge.userId : proved ? (challenge.userId ?? (await byHash(challenge.phoneHash, tx))?.id) : null;
    if (!userId) return;
    const user = await must(userId, tx);
    const locked = await lock(tx, userId, 'not_me', { type: 'system', job: 'auth.not_me' });
    if (!locked && user.status !== 'suspended') return; // already dealt with
    await ctx.emit(tx, { type: 'security.case_needed', aggregate: 'user', aggregateId: userId, payload: { user_id: userId, reason: 'not_me', source_id: challenge.id } });
    ctx.telemetry.auth.inc({ event: 'not_me' });
  };

  const summary = (r: UserRow | null): UserSummary | null => r && { id: r.id, firstName: r.firstName, lastName: r.lastName, roles: r.roles as Role[], status: r.status, showFirstName: r.showFirstName };
  const phoneOf = async (id: Uuid) => ctx.crypto.decryptPhone((await must(id)).phoneEnc);
  const port: IdentityPort = {
    getUser: async (id, tx) => summary(await byId(id, tx)),
    findByPhone: async (e164) => summary(await byHash(ctx.crypto.phoneHash(e164))),
    revealPhone: (id) => phoneOf(id),
    maskedPhone: async (id) => maskPhone(await phoneOf(id)),
    async contactChannels(id) {
      const rows = await ctx.db.primary.select().from(schema.devices).where(eq(schema.devices.userId, id));
      return { email: (await byId(id))?.email ?? null, pushTokens: rows.flatMap((r) => (r.pushToken ? [{ deviceId: r.id, token: r.pushToken }] : [])) };
    },
    // The check compared these names with the document, and they can't change while it is in force.
    async verifiedLegalName(id) {
      const [user, rows] = await Promise.all([byId(id), checks.all({ type: 'user', id })]);
      return user && rows.some((r) => r.kind === 'identity' && inForce(r, ctx.clock.now())) ? `${user.firstName} ${user.lastName}` : null;
    },
    async preferences(id) {
      const [row] = await ctx.db.primary.select().from(schema.renterProfiles).where(eq(schema.renterProfiles.userId, id));
      return row ? { areaIds: row.areas.filter(Boolean), budgetMin: row.budgetMin, budgetMax: row.budgetMax, bedrooms: row.bedrooms ?? [] } : null;
    },
    async inspectionHours(id, tx) {
      const db = ctx.db.on(tx);
      const rows = await db.select().from(schema.inspectionHours).where(eq(schema.inspectionHours.userId, id)).orderBy(schema.inspectionHours.weekday);
      const [profile] = await db.select({ gap: schema.agentProfiles.inspectionGapMin }).from(schema.agentProfiles).where(eq(schema.agentProfiles.userId, id));
      return { gapMinutes: profile?.gap ?? 30, hours: rows.map((r) => ({ weekday: r.weekday, opens: r.opens!.slice(0, 5), closes: r.closes!.slice(0, 5) })) };
    },
    agentAreas: async (id) => (await ctx.db.primary.select({ id: schema.agentAreas.areaId }).from(schema.agentAreas).where(eq(schema.agentAreas.agentId, id))).map((a) => a.id),
    async lockSignIn(id, reason, tx) {
      const work = (t: Tx) => lock(t, id, reason, { type: 'system', job: 'identity.lock' });
      await (tx ? work(tx) : ctx.db.tx(work));
    },
    async restoreSignIn(id, reason, by, tx) {
      const open = await q(tx).update(u).set({ status: 'active' }).where(and(eq(u.id, id), eq(u.status, 'locked'))).returning({ id: u.id });
      if (open.length > 0) await ctx.audit(tx, { actor: by, action: 'user.unlocked', entity: { type: 'user', id }, before: { status: 'locked' }, after: { status: 'active' }, reason });
      return open.length > 0;
    },
    async activeStaff(id, tx) {
      const [row] = await ctx.db.on(tx).select({ id: su.id, roles: su.roles }).from(su).where(and(eq(su.id, id), eq(su.status, 'active')));
      return row ? { id: row.id, roles: (row.roles ?? []) as StaffRole[] } : null;
    },
    /** Told to us, or the same email address on both accounts. */
    async relatedUsers(id, tx) {
      const db = ctx.db.on(tx);
      const [told, own] = [await db.select({ id: schema.staffRelations.userId }).from(schema.staffRelations).where(eq(schema.staffRelations.staffId, id)), await db.select({ id: u.id }).from(u).innerJoin(su, eq(su.email, u.email)).where(eq(su.id, id))];
      return [...new Set([...told, ...own].map((x) => x.id))];
    },
    async revokeAllSessions(id, _reason, tx) { await sessions.revokeAll(id, tx); },
    async anonymise(id, tx) {
      const nothing = randomBytes(32);
      await sessions.revokeAll(id, tx);
      await q(tx).update(u).set({ phoneEnc: nothing, phoneHash: nothing, firstName: 'Deleted', lastName: 'user', email: null, status: 'deleted', deletedAt: ctx.clock.now() }).where(eq(u.id, id));
      await q(tx).update(schema.sessions).set({ deviceId: null, ipCountry: null }).where(eq(schema.sessions.userId, id));
      await q(tx).delete(schema.devices).where(eq(schema.devices.userId, id));
      await q(tx).delete(schema.numberChanges).where(eq(schema.numberChanges.userId, id));
      await q(tx).delete(schema.otpChallenges).where(eq(schema.otpChallenges.userId, id));
      await q(tx).delete(schema.renterProfiles).where(eq(schema.renterProfiles.userId, id));
      await q(tx).delete(schema.agentAreas).where(eq(schema.agentAreas.agentId, id));
      await q(tx).delete(schema.inspectionHours).where(eq(schema.inspectionHours.userId, id));
      await q(tx).update(schema.agentProfiles).set({ about: null, photoKey: null, yearsLetting: null }).where(eq(schema.agentProfiles.userId, id));
      await q(tx).update(c).set({ details: {}, providerRef: null, documentKey: null }).where(and(eq(c.subjectType, 'user'), eq(c.subjectId, id)));
    },
  };
  return { byId, byHash, must, phoneChecked, lock, reportNotMe, port };
};
export type Accounts = ReturnType<typeof createAccounts>;

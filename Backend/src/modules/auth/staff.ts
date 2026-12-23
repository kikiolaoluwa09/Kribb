import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Actor, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { hashSecret, verifySecret } from '../../platform/crypto/index.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addHours, addMinutes } from '../../platform/time/index.js';
import type { Limits } from './limits.js';
import { STAFF_IDLE_MINUTES } from './sessions.js';
import { newSecret, secretHash, type Tokens } from './tokens.js';
import { matchTotp, newTotpSecret, totpUri } from './totp.js';

const SESSION_HOURS = 12;
const LOGIN_MINUTES = 5;
const RESET_MINUTES = 30;
const APPROVAL_HOURS = 24;
const RESET_KIND = 'staff_totp_reset';
/** Reset emails to one person. */
const RESET_EMAILS_PER_HOUR = 3;
const { staffUsers: su, staffSessions: ss, staffPasswordResets: pr, approvalRequests: ar } = schema;
type StaffRow = typeof su.$inferSelect;
type Staff = Extract<Actor, { type: 'staff' }>;

const loginToken = z.object({ staff: z.uuid(), exp: z.int(), /** Changes when the password does. */ mark: z.string(), secret: z.string().nullable() });
const resetPayload = z.object({ staff_id: z.uuid() });
export interface StaffSession { access_token: string; access_expires_at: string; refresh_token: string; session_expires_at: string }

/** Staff sign in with an email, a password and an authenticator app. Nothing here is shared with app accounts. */
export const createStaff = (ctx: AppContext, d: { tokens: Tokens; limits: Limits }) => {
  const subject = (kind: string, value: string) => ctx.crypto.hmac('staff-limit', `${kind}:${value.toLowerCase()}`);
  const mark = (s: StaffRow) => secretHash(s.passwordHash ?? '').slice(0, 16);
  const byEmail = async (email: string, tx?: Tx) => (await ctx.db.on(tx).select().from(su).where(eq(su.email, email)))[0];
  const live = (s: StaffRow | undefined): s is StaffRow => s?.status === 'active';
  let nobody: Promise<string> | null = null;
  /** Verified against when there is no such account, so an unknown email takes as long as a known one. */
  const nobodysHash = () => (nobody ??= hashSecret(newSecret().value));
  const audit = (tx: Tx, s: { id: Uuid }, action: string, more: object = {}) => ctx.audit(tx, { actor: { type: 'system', job: 'staff.auth' }, action, entity: { type: 'staff', id: s.id }, ...more });
  const totpSecret = (s: StaffRow) => (s.totpSecretEnc ? ctx.crypto.decrypt(s.totpSecretEnc, 'staff-totp') : Promise.resolve(null));
  const endSessions = (tx: Tx, staffId: Uuid) => q(tx).update(ss).set({ revokedAt: ctx.clock.now() }).where(and(eq(ss.staffId, staffId), isNull(ss.revokedAt)));

  /** Checks an authenticator code. Each code works once, even inside its 30 seconds. Return a refusal so the try is counted. */
  const tryTotp = async (tx: Tx, staffId: Uuid, secret: string, code: string): Promise<AppError | null> => {
    const who = subject('totp', staffId);
    await d.limits.enter(tx, who, 'staff_totp');
    const [row] = await q(tx).select().from(su).where(eq(su.id, staffId)).for('update');
    const step = matchTotp(secret, code, ctx.clock.now());
    if (step === null || (row?.totpLastStep ?? -1) >= step) {
      ctx.telemetry.auth.inc({ event: 'staff_totp_wrong' });
      return (await d.limits.failed(tx, who, 'staff_totp')) ?? fail('OTP_INVALID');
    }
    await d.limits.succeeded(tx, who, 'staff_totp');
    await q(tx).update(su).set({ totpLastStep: step }).where(eq(su.id, staffId));
    return null;
  };

  const login = async (tx: Tx, email: string, password: string): Promise<{ login_token: string; expires_at: string; enrolment: { secret: string; uri: string } | null } | AppError> => {
    const who = subject('password', email);
    await d.limits.enter(tx, who, 'staff_password');
    const row = await byEmail(email, tx);
    const right = await verifySecret(row?.passwordHash ?? (await nobodysHash()), password);
    if (!right || !row?.passwordHash || !live(row)) {
      ctx.telemetry.auth.inc({ event: 'staff_password_wrong' });
      return (await d.limits.failed(tx, who, 'staff_password')) ?? fail('UNAUTHENTICATED');
    }
    await d.limits.succeeded(tx, who, 'staff_password');
    // First sign-in, or after an approved reset: show a new secret now and keep it only once a code from it has been entered.
    const secret = row.totpSecretEnc ? null : newTotpSecret();
    const expires = addMinutes(ctx.clock.now(), LOGIN_MINUTES);
    const claims = { staff: row.id, exp: expires.getTime(), mark: mark(row), secret } satisfies z.infer<typeof loginToken>;
    return {
      login_token: (await ctx.crypto.encrypt(JSON.stringify(claims), 'staff-login')).toString('base64url'), expires_at: expires.toISOString(),
      enrolment: secret ? { secret, uri: totpUri(secret, row.email!) } : null,
    };
  };

  const readLogin = async (token: string) => {
    const c = await ctx.crypto.decrypt(Buffer.from(token, 'base64url'), 'staff-login').then((t) => loginToken.safeParse(JSON.parse(t)), () => null);
    if (!c?.success || c.data.exp <= ctx.clock.now().getTime()) throw fail('UNAUTHENTICATED');
    return c.data;
  };
  const accessFor = (staffId: Uuid, sid: Uuid) => { const { token, expiresAt } = d.tokens.issue('access', { sub: staffId, sid, role: 'staff' }); return { access_token: token, access_expires_at: expiresAt.toISOString() }; };

  const finish = async (tx: Tx, token: string, code: string, ip: string): Promise<StaffSession | AppError> => {
    const c = await readLogin(token);
    const [row] = await q(tx).select().from(su).where(eq(su.id, c.staff)).for('update');
    if (!live(row) || mark(row) !== c.mark) throw fail('UNAUTHENTICATED');
    const enrolled = await totpSecret(row);
    const secret = enrolled ?? c.secret;
    // Someone enrolled since this token was made, or the authenticator was reset: start again.
    if (!secret || (enrolled !== null && c.secret !== null)) throw fail('UNAUTHENTICATED');
    const wrong = await tryTotp(tx, row.id, secret, code);
    if (wrong) return wrong;
    if (!enrolled) {
      await q(tx).update(su).set({ totpSecretEnc: await ctx.crypto.encrypt(secret, 'staff-totp') }).where(eq(su.id, row.id));
      await audit(tx, row, 'staff.totp_enrolled', { ip });
    }
    const now = ctx.clock.now();
    const refresh = newSecret();
    const id = newId();
    const expiresAt = addHours(now, SESSION_HOURS);
    await q(tx).insert(ss).values({ id, staffId: row.id, refreshTokenHash: refresh.hash, expiresAt, lastSeenAt: now, createdAt: now });
    await audit(tx, row, 'staff.signed_in', { ip });
    ctx.telemetry.auth.inc({ event: 'staff_signed_in' });
    return { ...accessFor(row.id, id), refresh_token: refresh.value, session_expires_at: expiresAt.toISOString() };
  };

  /** Rotates the token. The session still ends 12 hours after sign-in, or after 30 idle minutes. */
  const refresh = async (tx: Tx, token: string): Promise<StaffSession | AppError> => {
    const now = ctx.clock.now();
    const old = secretHash(token);
    const next = newSecret();
    const [row] = await q(tx).update(ss).set({ refreshTokenHash: next.hash, previousTokenHashes: sql`ARRAY[${old}]::text[] || ${ss.previousTokenHashes}`, lastSeenAt: now })
      .where(and(eq(ss.refreshTokenHash, old), isNull(ss.revokedAt), gt(ss.expiresAt, now), gt(ss.lastSeenAt, addMinutes(now, -STAFF_IDLE_MINUTES)))).returning();
    if (row) {
      const [who] = await q(tx).select().from(su).where(eq(su.id, row.staffId));
      if (!live(who)) throw fail('UNAUTHENTICATED');
      return { ...accessFor(row.staffId, row.id), refresh_token: next.value, session_expires_at: row.expiresAt.toISOString() };
    }
    const [reused] = await q(tx).update(ss).set({ revokedAt: now }).where(and(sql`${ss.previousTokenHashes} @> ARRAY[${old}]::text[]`, isNull(ss.revokedAt))).returning();
    if (!reused) throw fail('UNAUTHENTICATED');
    await audit(tx, { id: reused.staffId }, 'staff.session_revoked', { reason: 'refresh_reused' });
    ctx.telemetry.auth.inc({ event: 'staff_refresh_reused' });
    return fail('UNAUTHENTICATED');
  };
  const logout = async (tx: Tx, staff: Staff) => {
    await q(tx).update(ss).set({ revokedAt: ctx.clock.now() }).where(and(eq(ss.id, staff.sessionId), isNull(ss.revokedAt)));
    await ctx.audit(tx, { actor: staff, action: 'staff.signed_out', entity: { type: 'staff', id: staff.id } });
  };

  /** Always answers the same. The lookup and the email happen in a worker, so timing says nothing either. */
  const askReset = (tx: Tx, email: string) => q(tx).select({ id: su.id }).from(su).where(and(eq(su.email, email), eq(su.status, 'active')))
    .then(async ([row]) => { if (row) await ctx.emit(tx, { type: 'staff.password_reset_requested', aggregate: 'staff', aggregateId: row.id, payload: { staff_id: row.id } }); });
  const sendReset = async (eventId: string, staffId: Uuid): Promise<void> => {
    const [row] = await ctx.db.primary.select().from(su).where(eq(su.id, staffId));
    if (!live(row) || !row.email) return;
    const now = ctx.clock.now();
    // Derived from the event, so a job that runs twice sends the same link.
    const token = ctx.crypto.hmac('staff-reset', eventId).toString('base64url');
    const sent = await ctx.db.tx(async (tx) => {
      await q(tx).select({ id: su.id }).from(su).where(eq(su.id, staffId)).for('update');
      const recent = await q(tx).select().from(pr).where(and(eq(pr.staffId, staffId), gt(pr.createdAt, addHours(now, -1))));
      const again = recent.some((r) => r.tokenHash === secretHash(token));
      if (!again && recent.length >= RESET_EMAILS_PER_HOUR) return false;
      if (!again) await q(tx).insert(pr).values({ id: newId(), staffId, tokenHash: secretHash(token), createdAt: now, expiresAt: addMinutes(now, RESET_MINUTES) });
      return true;
    });
    if (!sent) return;
    const link = `${(ctx.env.CONSOLE_URL ?? '').replace(/\/$/, '')}/reset-password#token=${token}`;
    await ctx.adapters.email.send({ to: row.email, template: 'staff_password_reset', data: { link, minutes: RESET_MINUTES }, idempotencyKey: `staff-reset-${eventId}` });
  };
  /** The link alone isn't enough: whoever reads the mailbox would also need the authenticator. */
  const reset = async (tx: Tx, i: { token: string; password: string; totp?: string | undefined }, ip: string): Promise<null | AppError> => {
    const now = ctx.clock.now();
    const [link] = await q(tx).select().from(pr).where(and(eq(pr.tokenHash, secretHash(i.token)), isNull(pr.usedAt), gt(pr.expiresAt, now))).for('update');
    const [row] = link ? await q(tx).select().from(su).where(eq(su.id, link.staffId)).for('update') : [];
    if (!link || !live(row)) throw fail('UNAUTHENTICATED');
    const secret = await totpSecret(row);
    if (secret) {
      if (!i.totp) throw invalidField('totp_code', 'required');
      const wrong = await tryTotp(tx, row.id, secret, i.totp);
      if (wrong) return wrong;
    }
    if (row.email && i.password.toLowerCase().includes(row.email.split('@')[0]!.toLowerCase())) throw invalidField('password', 'contains_your_email');
    await q(tx).update(su).set({ passwordHash: await hashSecret(i.password) }).where(eq(su.id, row.id));
    await q(tx).update(pr).set({ usedAt: now }).where(and(eq(pr.staffId, row.id), isNull(pr.usedAt)));
    await endSessions(tx, row.id);
    await d.limits.succeeded(tx, subject('password', row.email!), 'staff_password');
    await audit(tx, row, 'staff.password_reset', { ip });
    return null;
  };

  // ── Lost authenticator: one admin asks, another approves ────
  const mayReset = (admin: Staff, id: Uuid | null, makerId: Uuid, ip: string) => ctx.authorize(admin, 'staff.reset_totp', { resource: { makerId }, context: { accountStatus: 'active' }, entity: { type: 'staff', id }, ip });
  const askTotpReset = async (tx: Tx, admin: Staff, staffId: Uuid, reason: string, ip: string): Promise<Uuid> => {
    // The matrix rule is "not your own": here, not your own authenticator.
    await mayReset(admin, staffId, staffId, ip);
    const [row] = await q(tx).select().from(su).where(eq(su.id, staffId)).for('update');
    if (!live(row)) throw fail('NOT_FOUND');
    const open = await q(tx).select().from(ar).where(and(eq(ar.kind, RESET_KIND), eq(ar.status, 'pending'), sql`${ar.payload}->>'staff_id' = ${staffId}`));
    const now = ctx.clock.now();
    if (open.some((r) => r.createdAt > addHours(now, -APPROVAL_HOURS))) throw fail('STATE_CHANGED');
    for (const r of open) await q(tx).update(ar).set({ status: 'expired', decidedAt: now }).where(eq(ar.id, r.id));
    const id = newId();
    await q(tx).insert(ar).values({ id, kind: RESET_KIND, payload: { staff_id: staffId }, reason, makerId: admin.id, status: 'pending', createdAt: now });
    await ctx.audit(tx, { actor: admin, action: 'staff.totp_reset_requested', entity: { type: 'staff', id: staffId }, reason, evidence: { approval_id: id }, ip });
    return id;
  };
  const approveTotpReset = async (tx: Tx, admin: Staff, id: Uuid, ip: string): Promise<void> => {
    const [request] = await q(tx).select().from(ar).where(and(eq(ar.id, id), eq(ar.kind, RESET_KIND))).for('update');
    if (!request) throw fail('NOT_FOUND');
    const { staff_id: staffId } = resetPayload.parse(request.payload);
    await mayReset(admin, staffId, request.makerId, ip);
    await mayReset(admin, staffId, staffId, ip);
    const now = ctx.clock.now();
    if (request.status !== 'pending' || request.createdAt <= addHours(now, -APPROVAL_HOURS)) throw fail('STATE_CHANGED');
    await q(tx).update(ar).set({ status: 'approved', checkerId: admin.id, decidedAt: now }).where(eq(ar.id, id));
    // The password goes too. Otherwise whoever knows it could enrol their own authenticator before the owner does.
    await q(tx).update(su).set({ totpSecretEnc: null, totpLastStep: null, passwordHash: null }).where(eq(su.id, staffId));
    await endSessions(tx, staffId);
    await ctx.emit(tx, { type: 'staff.password_reset_requested', aggregate: 'staff', aggregateId: staffId, payload: { staff_id: staffId } });
    await ctx.audit(tx, { actor: admin, action: 'staff.totp_reset', entity: { type: 'staff', id: staffId }, evidence: { approval_id: id, requested_by: request.makerId }, ip });
    ctx.telemetry.auth.inc({ event: 'staff_totp_reset' });
  };
  return { login, finish, refresh, logout, askReset, sendReset, reset, askTotpReset, approveTotpReset };
};
export type StaffAuth = ReturnType<typeof createStaff>;

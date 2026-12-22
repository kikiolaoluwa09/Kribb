import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Role, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail, invalidField, isUniqueViolation } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addHours } from '../../platform/time/index.js';
import { OPEN_CHANGES, type Accounts } from './accounts.js';
import { notMeLink, type Issued, type Otp, type OtpChannel } from './otp.js';
import type { Sessions } from './sessions.js';
import { inForce, readChecks } from './verified.js';

/** E19. */
const PAYOUT_FREEZE_HOURS = 48;
const t = schema.numberChanges;
const u = schema.users;
export type ChangeStep = { status: 'manual_review' } | { status: 'selfie_pending'; sessionToken: string };

/**
 * Step-up, then a code on the new number, then a selfie matched against the stored identity check. Until the match
 * succeeds nothing about the account changes. Whether the new number already has an account is never said.
 */
export const createNumberChange = (ctx: AppContext, d: { otp: Otp; accounts: Accounts; sessions: Sessions }) => {
  const checks = readChecks(ctx);
  const close = (reason: string) => ({ status: 'failed', failureReason: reason, completedAt: ctx.clock.now() });

  const start = async (userId: Uuid, phone: string, channel: OtpChannel): Promise<Issued> => {
    const user = await d.accounts.must(userId);
    const { enc, hash } = await ctx.crypto.encryptPhone(phone);
    if (hash.equals(user.phoneHash)) throw invalidField('phone', 'same_number');
    const sent = await d.otp.issue({ phone, channel, purpose: 'number_change', userId });
    await ctx.db.tx(async (tx) => {
      await q(tx).select({ id: u.id }).from(u).where(eq(u.id, userId)).for('update');
      await q(tx).update(t).set(close('replaced')).where(and(eq(t.userId, userId), inArray(t.status, OPEN_CHANGES)));
      await q(tx).insert(t).values({ id: newId(), userId, newPhoneEnc: enc, newPhoneHash: hash, status: 'code_pending', challengeId: sent.challengeId, createdAt: ctx.clock.now() });
    });
    return sent;
  };

  const confirm = async (userId: Uuid, challengeId: Uuid, code: string): Promise<ChangeStep | AppError> => {
    const step = await ctx.db.tx(async (tx) => {
      const [change] = await q(tx).select().from(t).where(and(eq(t.challengeId, challengeId), eq(t.userId, userId))).for('update');
      const identity = (await checks.all({ type: 'user', id: userId }, tx)).find((c) => c.kind === 'identity' && c.providerRef && inForce(c, ctx.clock.now()));
      // The code was right last time, but the identity provider was down. Carry on from there.
      if (change?.status === 'selfie_pending' && !change.providerRef && identity) return { change, originalRef: identity.providerRef! };
      if (change?.status !== 'code_pending') throw fail('OTP_EXPIRED');
      const challenge = await d.otp.attempt(tx, { challengeId, code, purpose: 'number_change', userId });
      if (challenge instanceof AppError) return challenge;
      if (!identity) {
        await q(tx).update(t).set({ status: 'manual_review' }).where(eq(t.id, change.id));
        await ctx.emit(tx, { type: 'security.case_needed', aggregate: 'user', aggregateId: userId, payload: { user_id: userId, reason: 'number_change_review', source_id: change.id } });
        return { change, originalRef: null };
      }
      await q(tx).update(t).set({ status: 'selfie_pending' }).where(eq(t.id, change.id));
      return { change, originalRef: identity.providerRef! };
    });
    if (step instanceof AppError) return step;
    if (step.originalRef === null) return { status: 'manual_review' };
    const { ref, sessionToken } = await ctx.adapters.identity.startSelfieMatch({ userId, originalRef: step.originalRef });
    await ctx.db.primary.update(t).set({ providerRef: ref }).where(and(eq(t.id, step.change.id), eq(t.status, 'selfie_pending')));
    return { status: 'selfie_pending', sessionToken };
  };

  const refuse = (id: Uuid, userId: Uuid, reason: string) => ctx.db.tx(async (tx) => {
    const closed = await q(tx).update(t).set(close(reason)).where(and(eq(t.id, id), eq(t.status, 'selfie_pending'))).returning({ id: t.id });
    if (closed.length === 0) return;
    await ctx.emit(tx, { type: 'security.number_change_failed', aggregate: 'user', aggregateId: userId, audience: [userId], payload: { user_id: userId, number_change_id: id } });
    ctx.telemetry.auth.inc({ event: 'number_change_failed' });
  });

  /** The provider says a selfie match may be ready. Safe to repeat, and to run for a ref that isn't ours. */
  const settle = async (ref: string): Promise<void> => {
    const [open] = await ctx.db.primary.select().from(t).where(and(eq(t.providerRef, ref), eq(t.status, 'selfie_pending')));
    if (!open) return;
    const result = await ctx.adapters.identity.getResult(ref);
    if (result.status === 'pending') return;
    if (result.status === 'failed') return refuse(open.id, open.userId, result.reason ?? 'not_accepted');
    try {
      const refused = await ctx.db.tx(async (tx) => {
        const [user] = await q(tx).select().from(u).where(eq(u.id, open.userId)).for('update');
        const [change] = await q(tx).select().from(t).where(and(eq(t.id, open.id), eq(t.status, 'selfie_pending'))).for('update');
        if (!change) return null;
        if (user!.status !== 'active') return 'account_not_active';
        const taken = await q(tx).select({ id: u.id }).from(u).where(and(eq(u.phoneHash, change.newPhoneHash), ne(u.id, user!.id)));
        if (taken.length > 0) return 'number_taken';
        const now = ctx.clock.now();
        const frozenUntil = addHours(now, PAYOUT_FREEZE_HOURS);
        await q(tx).update(u).set({ phoneEnc: change.newPhoneEnc, phoneHash: change.newPhoneHash }).where(eq(u.id, user!.id));
        await q(tx).update(t).set({ status: 'completed', completedAt: now, oldPhoneEnc: user!.phoneEnc }).where(eq(t.id, change.id));
        await d.sessions.revokeAll(user!.id, tx);
        // If the freeze can't be placed, the whole change is undone.
        await ctx.ports.payoutAccounts.freezeChanges(user!.id, frozenUntil, 'number_changed', tx);
        await d.accounts.phoneChecked(tx, user!.id);
        await ctx.audit(tx, { actor: { type: 'system', job: 'auth.number_change' }, action: 'user.number_changed', entity: { type: 'user', id: user!.id }, evidence: { number_change_id: change.id, roles: user!.roles as Role[] } });
        await ctx.emit(tx, { type: 'security.number_changed', aggregate: 'user', aggregateId: user!.id, audience: [user!.id], payload: { user_id: user!.id, number_change_id: change.id, payouts_frozen_until: frozenUntil.toISOString() } });
        ctx.telemetry.auth.inc({ event: 'number_changed' });
        return null;
      });
      if (refused) await refuse(open.id, open.userId, refused);
    } catch (e) {
      if (!isUniqueViolation(e, 'users_phone_hash_key')) throw e;
      await refuse(open.id, open.userId, 'number_taken'); // someone signed up with it a moment ago
    }
  };

  /** Tells the old number. Its last copy is cleared once the message is out. */
  const warnOldNumber = async (changeId: Uuid): Promise<void> => {
    const [change] = await ctx.db.primary.select().from(t).where(eq(t.id, changeId));
    if (!change?.oldPhoneEnc) return;
    const link = ctx.env.PUBLIC_WEB_URL && change.challengeId ? ` Not you? ${notMeLink(ctx.env.PUBLIC_WEB_URL, change.challengeId)}` : ' Not you? Contact Kribb support now.';
    await ctx.adapters.sms.send({ to: await ctx.crypto.decryptPhone(change.oldPhoneEnc), body: `Your Kribb account now uses a different phone number.${link}`, idempotencyKey: `old-number-${change.id}` });
    await ctx.db.primary.update(t).set({ oldPhoneEnc: null }).where(eq(t.id, change.id));
  };
  return { start, confirm, settle, warnOldNumber };
};
export type NumberChange = ReturnType<typeof createNumberChange>;

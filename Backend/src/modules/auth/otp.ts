import { randomInt, timingSafeEqual } from 'node:crypto';
import { and, asc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { ProviderError } from '../../adapters/guard.js';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addMs, addMinutes } from '../../platform/time/index.js';
import type { Limits } from './limits.js';

export type OtpPurpose = 'sign_in' | 'number_change' | 'step_up';
export type OtpChannel = 'sms' | 'voice';
export type Challenge = typeof schema.otpChallenges.$inferSelect;
export interface Issued { challengeId: Uuid; resendAt: Date; voiceAvailable: boolean }

export const CODE_MINUTES = 5;
const RESEND_SECONDS = 60;
const SENDS_PER_HOUR = 5;
const MAX_TRIES = 5;
const t = schema.otpChallenges;

export const createOtp = (ctx: AppContext, limits: Limits) => {
  const codeHash = (id: Uuid, code: string) => ctx.crypto.hmac('otp', `${id}:${code}`);
  const wording = (id: Uuid, code: string) =>
    `${code} is your Kribb code. It lasts ${CODE_MINUTES} minutes. Never share it.${ctx.env.PUBLIC_WEB_URL ? ` Not you? ${notMeLink(ctx.env.PUBLIC_WEB_URL, id)}` : ''}`;

  /** Sends one code. It never looks up an account, so a number that has one is answered exactly like one that doesn't. */
  const issue = async (i: { phone: string; channel: OtpChannel; purpose: OtpPurpose; /** The asking app installation, or the signed-in user. */ deviceId?: Uuid; userId?: Uuid }): Promise<Issued> => {
    const phoneHash = ctx.crypto.phoneHash(i.phone);
    const { enc: phoneEnc } = await ctx.crypto.encryptPhone(i.phone);
    const id = newId();
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = ctx.clock.now();
    const voiceAvailable = await ctx.db.tx(async (tx) => {
      // One request per number at a time, so two at once can't both pass the limits.
      await q(tx).execute(sql`SELECT pg_advisory_xact_lock(${phoneHash.readBigInt64BE(0).toString()}::bigint)`);
      await limits.check(tx, phoneHash, i.purpose);
      const hour = await q(tx).select().from(t).where(and(eq(t.phoneHash, phoneHash), gt(t.createdAt, addMinutes(now, -60)))).orderBy(asc(t.createdAt));
      const same = hour.filter((c) => c.purpose === i.purpose);
      const wait = (until: Date) => fail('RATE_LIMITED', { retry_after: Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000)) });
      const last = same.at(-1);
      if (last && last.createdAt > addMs(now, -RESEND_SECONDS * 1000)) throw wait(addMs(last.createdAt, RESEND_SECONDS * 1000));
      if (hour.length >= SENDS_PER_HOUR) throw wait(addMinutes(hour.at(-SENDS_PER_HOUR)!.createdAt, 60));
      // Only what this caller asked for. Counting everyone's would tell a stranger that the number was used lately.
      const texts = same.filter((c) => c.channel === 'sms' && (i.deviceId ? c.installationId === i.deviceId : c.userId === i.userId));
      const undelivered = texts.some((c) => c.deliveryFailedAt);
      if (i.channel === 'voice' && texts.length < 2 && !undelivered) throw invalidField('channel', 'voice_not_available_yet');
      await q(tx).update(t).set({ supersededAt: now }).where(and(eq(t.phoneHash, phoneHash), eq(t.purpose, i.purpose), isNull(t.supersededAt), isNull(t.usedAt)));
      await q(tx).insert(t).values({
        id, phoneHash, phoneEnc, purpose: i.purpose, channel: i.channel, codeHash: codeHash(id, code).toString('hex'),
        expiresAt: addMinutes(now, CODE_MINUTES), installationId: i.deviceId ?? null, userId: i.userId ?? null, createdAt: now,
      });
      return undelivered || texts.length + (i.channel === 'sms' ? 1 : 0) >= 2;
    });
    try {
      const { ref } = i.channel === 'voice'
        ? await ctx.adapters.sms.sendVoiceOtp({ to: i.phone, code, idempotencyKey: id })
        : await ctx.adapters.sms.send({ to: i.phone, body: wording(id, code), idempotencyKey: id });
      await ctx.db.primary.update(t).set({ providerRef: ref }).where(eq(t.id, id));
      ctx.telemetry.auth.inc({ event: 'code_sent' });
    } catch (e) {
      ctx.telemetry.auth.inc({ event: 'code_send_failed' });
      // It may have gone out, so carry on: the person either gets it or asks again in a minute.
      if (!(e instanceof ProviderError && e.outcomeUnknown)) {
        await ctx.db.primary.delete(t).where(eq(t.id, id)); // nothing was sent, so it doesn't count against them
        throw e;
      }
    }
    return { challengeId: id, resendAt: addMs(now, RESEND_SECONDS * 1000), voiceAvailable };
  };

  /**
   * Tries a code. A wrong one comes back as an AppError to be returned, not thrown, so that the try is still counted when
   * the caller's transaction commits. Tries for one number run one at a time.
   */
  const attempt = async (tx: Tx, i: { challengeId: Uuid; code: string; purpose?: OtpPurpose; userId?: Uuid }): Promise<Challenge | AppError> => {
    const [found] = await q(tx).select().from(t).where(eq(t.id, i.challengeId));
    if (!found || (i.purpose && found.purpose !== i.purpose) || (i.userId && found.userId !== i.userId)) throw fail('OTP_EXPIRED');
    const purpose = found.purpose as OtpPurpose;
    await limits.enter(tx, found.phoneHash, purpose);
    const now = ctx.clock.now();
    const [open] = await q(tx).select().from(t).where(and(eq(t.id, found.id), isNull(t.usedAt), isNull(t.supersededAt), gt(t.expiresAt, now), lt(t.attempts, MAX_TRIES))).for('update');
    if (!open) throw fail('OTP_EXPIRED');
    if (!timingSafeEqual(codeHash(open.id, i.code), Buffer.from(open.codeHash, 'hex'))) {
      await q(tx).update(t).set({ attempts: open.attempts + 1 }).where(eq(t.id, open.id));
      ctx.telemetry.auth.inc({ event: 'code_wrong' });
      return (await limits.failed(tx, open.phoneHash, purpose)) ?? fail('OTP_INVALID', { tries_left: MAX_TRIES - open.attempts - 1 });
    }
    await limits.succeeded(tx, open.phoneHash, purpose);
    const [used] = await q(tx).update(t).set({ usedAt: now }).where(eq(t.id, open.id)).returning();
    return used!;
  };

  /** From the SMS provider's report. A repeat changes nothing. */
  const deliveryFailed = (tx: Tx, ref: string) => q(tx).update(t).set({ deliveryFailedAt: ctx.clock.now() }).where(and(eq(t.providerRef, ref), eq(t.channel, 'sms'), isNull(t.deliveryFailedAt)));

  const get = async (tx: Tx, id: Uuid): Promise<Challenge | null> => (await q(tx).select().from(t).where(eq(t.id, id)))[0] ?? null;
  const belongsTo = (tx: Tx, id: Uuid, userId: Uuid) => q(tx).update(t).set({ userId }).where(eq(t.id, id));
  return { issue, attempt, deliveryFailed, get, belongsTo };
};
export type Otp = ReturnType<typeof createOtp>;
export const notMeLink = (web: string, challengeId: Uuid): string => `${web.replace(/\/$/, '')}/not-me/${challengeId}`;

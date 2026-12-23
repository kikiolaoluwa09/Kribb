import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { SmsProvider } from '../../contracts/adapters.js';
import { addHours, addMinutes, type Clock } from '../../platform/time/index.js';
import { postJson } from '../http.js';
import { WebhookError } from '../webhook-signature.js';

const accepted = z.object({ message_id: z.union([z.string(), z.number()]).transform(String) });
const called = z.object({ message_id: z.union([z.string(), z.number()]).transform(String).optional(), pinId: z.string().optional(), pin_id: z.string().optional() });
// The report also quotes the number and the whole message, code included. Neither is read past this point.
const report = z.object({ message_id: z.union([z.string(), z.number()]).transform(String), status: z.string(), sent_at: z.string() });

const FAILED = new Set(['message failed', 'rejected', 'expired', 'dnd active on phone number']);
/** Reports carry no signing time, only when the message was sent, and may come hours later (G-55). */
const REPORT_MAX_AGE_HOURS = 24;

export const createTermii = (o: { apiKey: string; baseUrl: string; senderId: string; webhookSecret: string; clock: Clock }): SmsProvider => {
  const url = (path: string) => `${o.baseUrl.replace(/\/$/, '')}${path}`;
  const to = (e164: string) => e164.replace(/^\+/, '');
  return {
    async send(i) {
      // `dnd` is the route for one-time codes and alerts: it also reaches numbers that block marketing.
      const r = await postJson('sms', url('/api/sms/send'), { api_key: o.apiKey, to: to(i.to), from: o.senderId, sms: i.body, type: 'plain', channel: 'dnd' }, accepted);
      return { ref: r.message_id };
    },
    async sendVoiceOtp(i) {
      const r = await postJson('sms', url('/api/sms/otp/call'), { api_key: o.apiKey, phone_number: to(i.to), code: i.code }, called);
      return { ref: r.message_id ?? r.pinId ?? r.pin_id ?? i.idempotencyKey };
    },
    verifyWebhook(raw, h) {
      const given = Buffer.from(h.get('x-termii-signature') ?? '', 'hex');
      const expected = createHmac('sha512', o.webhookSecret).update(raw).digest();
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new WebhookError('bad_signature');
      let json: unknown;
      try { json = JSON.parse(raw.toString('utf8')); } catch { throw new WebhookError('malformed'); }
      const parsed = report.safeParse(json);
      if (!parsed.success) throw new WebhookError('malformed');
      const { message_id: ref, status, sent_at } = parsed.data;
      const signedAt = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(sent_at) ? sent_at : `${sent_at.replace(' ', 'T')}Z`);
      if (Number.isNaN(signedAt.getTime())) throw new WebhookError('malformed');
      const now = o.clock.now();
      if (signedAt < addHours(now, -REPORT_MAX_AGE_HOURS) || signedAt > addMinutes(now, 65)) throw new WebhookError('stale'); // 65: the time may be given in Lagos time
      const s = status.trim().toLowerCase();
      const type = FAILED.has(s) ? 'sms.failed' : s === 'delivered' ? 'sms.delivered' : 'sms.progress';
      return { eventId: `${ref}:${type}`, type, signedAt, data: { ref } };
    },
  };
};

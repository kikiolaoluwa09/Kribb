import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ParsedEvent } from '../contracts/adapters.js';

/** The signing scheme the fakes use: HMAC-SHA256 over "<timestamp>.<body>". Real adapters follow their provider's. */
export const SIGNATURE_MAX_AGE_MS = 5 * 60_000; // G-30: measured from the delivery's signature, not the event

export class WebhookError extends Error {
  constructor(readonly reason: 'bad_signature' | 'stale' | 'malformed') { super(reason); this.name = 'WebhookError'; }
}
const mac = (secret: string, timestamp: string, raw: Buffer) => createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest();

export const signWebhook = (secret: string, raw: Buffer, at: Date): Headers =>
  new Headers({ 'x-signature-timestamp': at.toISOString(), 'x-signature': mac(secret, at.toISOString(), raw).toString('hex') });

export const verifySignedWebhook = (secret: string, raw: Buffer, headers: Headers, now: Date): ParsedEvent => {
  const timestamp = headers.get('x-signature-timestamp') ?? '';
  const given = Buffer.from(headers.get('x-signature') ?? '', 'hex');
  const expected = mac(secret, timestamp, raw);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new WebhookError('bad_signature');
  const signedAt = new Date(timestamp);
  if (!(Math.abs(now.getTime() - signedAt.getTime()) <= SIGNATURE_MAX_AGE_MS)) throw new WebhookError('stale');
  try {
    const body = JSON.parse(raw.toString('utf8')) as { id: string; type: string; data: unknown };
    if (typeof body.id !== 'string' || typeof body.type !== 'string') throw new WebhookError('malformed');
    return { eventId: body.id, type: body.type, signedAt, data: body.data };
  } catch { throw new WebhookError('malformed'); }
};

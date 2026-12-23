import type { SmsProvider } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { ProviderError } from '../guard.js';
import { signWebhook, verifySignedWebhook } from '../webhook-signature.js';

export class FakeSms implements SmsProvider {
  readonly sent: { kind: 'sms' | 'voice'; to: string; body: string; idempotencyKey: string }[] = [];
  /** `refuse`: certainly not sent. `lose`: sent, but the answer never came back. */
  failing: 'refuse' | 'lose' | null = null;
  constructor(private readonly clock: Clock, private readonly secret = 'fake-sms-secret') {}
  private push(kind: 'sms' | 'voice', i: { to: string; body: string; idempotencyKey: string }) {
    if (this.failing === 'refuse') throw new ProviderError('sms', 'rejected', false);
    let n = this.sent.findIndex((s) => s.idempotencyKey === i.idempotencyKey);
    if (n < 0) n = this.sent.push({ kind, ...i }) - 1;
    if (this.failing === 'lose') throw new ProviderError('sms', 'timeout', true);
    return { ref: `sms_${n + 1}` };
  }
  async send(i: { to: string; body: string; idempotencyKey: string }) { return this.push('sms', i); }
  async sendVoiceOtp(i: { to: string; code: string; idempotencyKey: string }) { return this.push('voice', { to: i.to, body: i.code, idempotencyKey: i.idempotencyKey }); }
  verifyWebhook(raw: Buffer, h: Headers) { return verifySignedWebhook(this.secret, raw, h, this.clock.now()); }
  /** A delivery report. Real ones quote the number and the message, so this does too. */
  report(ref: string, type: 'sms.failed' | 'sms.delivered', eventId = `${ref}:${type}`) {
    const message = this.sent[Number(ref.replace('sms_', '')) - 1];
    const raw = Buffer.from(JSON.stringify({ id: eventId, type, data: { ref, receiver: message?.to, message: message?.body } }));
    return { raw, headers: signWebhook(this.secret, raw, this.clock.now()) };
  }
}

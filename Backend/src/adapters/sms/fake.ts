import type { SmsProvider } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { verifySignedWebhook } from '../webhook-signature.js';

export class FakeSms implements SmsProvider {
  readonly sent: { kind: 'sms' | 'voice'; to: string; body: string; idempotencyKey: string }[] = [];
  constructor(private readonly clock: Clock, private readonly secret = 'fake-sms-secret') {}
  private push(kind: 'sms' | 'voice', i: { to: string; body: string; idempotencyKey: string }) {
    let n = this.sent.findIndex((s) => s.idempotencyKey === i.idempotencyKey);
    if (n < 0) n = this.sent.push({ kind, ...i }) - 1;
    return { ref: `sms_${n + 1}` };
  }
  async send(i: { to: string; body: string; idempotencyKey: string }) { return this.push('sms', i); }
  async sendVoiceOtp(i: { to: string; code: string; idempotencyKey: string }) { return this.push('voice', { to: i.to, body: i.code, idempotencyKey: i.idempotencyKey }); }
  verifyWebhook(raw: Buffer, h: Headers) { return verifySignedWebhook(this.secret, raw, h, this.clock.now()); }
}

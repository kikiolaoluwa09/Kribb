import type { VoiceProxy } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { verifySignedWebhook } from '../webhook-signature.js';

export class FakeVoice implements VoiceProxy {
  readonly calls = new Map<string, { from: string; to: string }>();
  constructor(private readonly clock: Clock, private readonly secret = 'fake-voice-secret') {}
  async connect(i: { from: string; to: string; idempotencyKey: string }) { this.calls.set(i.idempotencyKey, { from: i.from, to: i.to }); return { ref: `call_${i.idempotencyKey}` }; }
  verifyWebhook(raw: Buffer, h: Headers) { return verifySignedWebhook(this.secret, raw, h, this.clock.now()); }
}

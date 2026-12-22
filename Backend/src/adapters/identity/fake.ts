import type { IdentityProvider } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { signWebhook, verifySignedWebhook } from '../webhook-signature.js';

export class FakeIdentity implements IdentityProvider {
  private n = 0;
  constructor(private readonly clock: Clock, private readonly secret = 'fake-identity-secret') {}
  private start() { const ref = `idv_${++this.n}`; return { ref, sessionToken: `session_${ref}` }; }
  async startSession(_: Parameters<IdentityProvider['startSession']>[0]) { return this.start(); }
  async startSelfieMatch(_: Parameters<IdentityProvider['startSelfieMatch']>[0]) { return this.start(); }
  verifyWebhook(raw: Buffer, h: Headers) { return verifySignedWebhook(this.secret, raw, h, this.clock.now()); }
  /** What the provider would post back once the person finishes. */
  result(ref: string, outcome: 'approved' | 'failed', legalName: string | null) {
    const raw = Buffer.from(JSON.stringify({ id: `evt_${ref}`, type: `identity.${outcome}`, data: { ref, legal_name: legalName } }));
    return { raw, headers: signWebhook(this.secret, raw, this.clock.now()) };
  }
}

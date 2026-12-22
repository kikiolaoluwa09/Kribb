import type { IdentityProvider, IdentityResult } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { ProviderError } from '../guard.js';
import { signWebhook, verifySignedWebhook } from '../webhook-signature.js';

const PENDING: IdentityResult = { status: 'pending', reason: null, method: null, legalName: null, expiresOn: null };

export class FakeIdentity implements IdentityProvider {
  private n = 0;
  private readonly results = new Map<string, IdentityResult>();
  readonly selfieMatches: { ref: string; originalRef: string }[] = [];
  /** True while the provider is unreachable. */
  down = false;
  constructor(private readonly clock: Clock, private readonly secret = 'fake-identity-secret') {}
  private start() {
    if (this.down) throw new ProviderError('identity', 'unavailable', false);
    const ref = `idv_${++this.n}`;
    return { ref, sessionToken: `session_${ref}` };
  }
  async startSession(_: Parameters<IdentityProvider['startSession']>[0]) { return this.start(); }
  async startSelfieMatch(i: Parameters<IdentityProvider['startSelfieMatch']>[0]) {
    const s = this.start();
    this.selfieMatches.push({ ref: s.ref, originalRef: i.originalRef });
    return s;
  }
  async getResult(ref: string) { return this.results.get(ref) ?? PENDING; }
  verifyWebhook(raw: Buffer, h: Headers) { return verifySignedWebhook(this.secret, raw, h, this.clock.now()); }
  /** Decides a check, and returns what the provider would post back. Like a real one, the body carries far more than we may keep. */
  result(ref: string, outcome: 'approved' | 'failed', legalName: string | null, more: Partial<IdentityResult> = {}) {
    this.results.set(ref, { ...PENDING, status: outcome, legalName, ...more });
    const personal = { nin: '12345678901', passport_number: 'A01234567', date_of_birth: '1990-04-03', photo: 'aGVsbG8=' };
    const raw = Buffer.from(JSON.stringify({ id: `evt_${ref}`, type: `identity.${outcome}`, data: { ref, legal_name: legalName, ...personal } }));
    return { raw, headers: signWebhook(this.secret, raw, this.clock.now()) };
  }
}

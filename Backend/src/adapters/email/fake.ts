import type { EmailProvider } from '../../contracts/adapters.js';

export class FakeEmail implements EmailProvider {
  readonly sent = new Map<string, Parameters<EmailProvider['send']>[0]>();
  async send(i: Parameters<EmailProvider['send']>[0]) {
    if (!this.sent.has(i.idempotencyKey)) this.sent.set(i.idempotencyKey, i);
    return { ref: `email_${i.idempotencyKey}` };
  }
}

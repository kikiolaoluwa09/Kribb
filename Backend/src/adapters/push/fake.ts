import type { PushProvider } from '../../contracts/adapters.js';

export class FakePush implements PushProvider {
  readonly sent: Parameters<PushProvider['send']>[0] = [];
  /** Tokens the provider will call dead. */
  readonly invalid = new Set<string>();
  async send(m: Parameters<PushProvider['send']>[0]) {
    return m.map((x) => {
      if (this.invalid.has(x.token)) return { token: x.token, ticket: null, error: 'invalid_token' as const };
      this.sent.push(x);
      return { token: x.token, ticket: `ticket_${this.sent.length}` };
    });
  }
  async receipts(tickets: string[]) { return Object.fromEntries(tickets.map((t) => [t, 'ok' as const])); }
}

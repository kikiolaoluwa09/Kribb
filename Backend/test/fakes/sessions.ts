import { createHmac } from 'node:crypto';
import type { Role, Session, SessionPort, StaffRole, Uuid } from '../../src/contracts/index.js';
import { newId } from '../../src/platform/ids.js';

/** Signs test sessions. Stands in for prompt 01's verifier; the key exists only here. */
export class TestSessions implements SessionPort {
  private readonly key = crypto.randomUUID();
  private readonly revoked = new Set<Uuid>();
  private sign(payload: string) { return createHmac('sha256', this.key).update(payload).digest('base64url'); }
  private issue(session: Session) {
    const payload = Buffer.from(JSON.stringify(session)).toString('base64url');
    return `${payload}.${this.sign(payload)}`;
  }
  user(id: Uuid, role: Role, accountStatus = 'active', sessionId: Uuid = newId()) { return this.issue({ actor: { type: 'user', id, role, sessionId }, accountStatus }); }
  staff(id: Uuid, roles: StaffRole[], sessionId: Uuid = newId()) { return this.issue({ actor: { type: 'staff', id, roles, sessionId }, accountStatus: 'active' }); }
  revoke(sessionId: Uuid) { this.revoked.add(sessionId); }
  async verify(token: string): Promise<Session | null> {
    const [payload, signature] = token.split('.');
    if (!payload || signature !== this.sign(payload)) return null;
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Session;
    return this.revoked.has(session.actor.sessionId) ? null : session;
  }
  async isLive(sessionId: Uuid) { return !this.revoked.has(sessionId); }
  async verifyStepUp(token: string) { return token === 'fresh'; }
}
export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

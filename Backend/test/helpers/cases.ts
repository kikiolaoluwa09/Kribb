import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, onTestFinished } from 'vitest';
import type { StaffRole, Uuid } from '../../src/contracts/index.js';
import { caseServices, casesModule } from '../../src/modules/cases/index.js';
import { paymentsModule } from '../../src/modules/payments/index.js';
import { termsModule } from '../../src/modules/terms/index.js';
import type { ConfigKey } from '../../src/platform/config/index.js';
import { schema } from '../../src/platform/db/index.js';
import { BOOTSTRAP } from '../../src/platform/db/seed.js';
import { newId } from '../../src/platform/ids.js';
import { incomingKey } from '../../src/platform/uploads/index.js';
import type { HarnessOptions } from './harness.js';
import { usePayments, type PaidRoom } from './payments.js';

export type User = { id: Uuid; token: string };
export interface Dispute { r: PaidRoom; id: Uuid; ngozi: User; lead: User }
export type Outcome = 'release' | 'refund' | 'not_upheld';
export const WHY = 'The photos show a different flat from the one that was advertised.';

/** Paid deals with the real cases on top. Money steps still wait for drain(). */
export const useCases = (o: HarnessOptions = {}) => {
  const m = usePayments({ more: [termsModule, paymentsModule, casesModule], ...o } as HarnessOptions);
  const { h, p, ok, db } = m;
  // Every test starts without a colleague's cases in the queues.
  beforeEach(async () => { await db().update(schema.cases).set({ status: 'closed' }); await m.float(); });
  let configured = 0;
  const c = {
    ...m,
    cs: () => caseServices(h.ctx),
    member: async (...roles: StaffRole[]): Promise<User> => { const id = await h.make.staff(roles); return { id, token: h.sessions.staff(id, roles) }; },
    reviewer: () => c.member('case_reviewer'),
    leader: () => c.member('case_lead'),
    raise: (r: PaidRoom, who: User = r.renter, body: object = {}) => p.post(`/v1/deals/${r.dealId}/cases`, { kind: 'listing_mismatch', description: 'It is not the flat in the photos.', ...body }, who.token),
    /** Raised by the renter and given to Ngozi. */
    async disputed(room?: Promise<PaidRoom> | PaidRoom, who: 'renter' | 'owner' = 'renter'): Promise<Dispute> {
      const r = await (room ?? m.funded(m.directPayable()));
      const id = (await ok(c.raise(r, r[who]))).id as Uuid;
      return c.staffed(r, id);
    },
    async staffed(r: PaidRoom, id: Uuid): Promise<Dispute> {
      const [ngozi, lead] = [await c.reviewer(), await c.leader()];
      await ok(p.post(`/v1/ops/cases/${id}/assign`, { staff_id: ngozi.id }, lead.token));
      return { r, id, ngozi, lead };
    },
    say: (id: Uuid, who: User, body = 'Here is my side.') => p.post(`/v1/cases/${id}/messages`, { body }, who.token),
    /** Everyone has replied, so it can be decided. */
    async ready(d: Promise<Dispute> | Dispute): Promise<Dispute> { const x = await d; for (const u of [x.r.renter, x.r.owner, x.r.agent]) if (u) await ok(c.say(x.id, u)); return x; },
    decide: (d: Pick<Dispute, 'id' | 'ngozi'>, outcome: Outcome, by: User = d.ngozi, more: { key?: string } = {}) => p.post(`/v1/ops/cases/${d.id}/decision`, { outcome, reason: WHY }, by.token, more),
    approve: (decisionId: Uuid, by: User) => p.post(`/v1/ops/decisions/${decisionId}/approve`, {}, by.token),
    review: (id: Uuid, who: User, reason = 'Please look at the photos again.') => p.post(`/v1/cases/${id}/review-request`, { reason }, who.token),
    /** Decided and, if it needs it, approved. */
    async decided(d: Promise<Dispute> | Dispute, outcome: Outcome): Promise<Dispute> {
      const x = await d;
      const made = await ok(c.decide(x, outcome));
      if (made.approval === 'pending') await ok(c.approve(made.id as Uuid, x.lead));
      return x;
    },
    row: async (id: Uuid) => (await db().select().from(schema.cases).where(eq(schema.cases.id, id)))[0]!,
    onDeal: (dealId: Uuid) => db().select().from(schema.cases).where(eq(schema.cases.dealId, dealId)).orderBy(schema.cases.id),
    decisions: (id: Uuid) => db().select().from(schema.caseDecisions).where(eq(schema.caseDecisions.caseId, id)).orderBy(schema.caseDecisions.id),
    page: async (id: Uuid, who: User): Promise<Record<string, any>> => (await ok(p.get(`/v1/cases/${id}`, who.token))) as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
    desk: async (id: Uuid, who: User): Promise<Record<string, any>> => (await ok(p.get(`/v1/ops/cases/${id}`, who.token))) as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
    audits: async (id: Uuid) => db().select().from(schema.auditLog).where(and(eq(schema.auditLog.entity, 'case'), eq(schema.auditLog.entityId, id))).orderBy(schema.auditLog.id),
    events: async (type: string, id: Uuid) => (await db().select().from(schema.domainEvents).where(and(eq(schema.domainEvents.type, type), eq(schema.domainEvents.aggregateId, id))).orderBy(schema.domainEvents.id)),
    /** A file sent the way the app does. */
    async file(id: Uuid, who: User, bytes?: Buffer, content_type = 'image/jpeg'): Promise<Uuid> {
      const body = bytes ?? (await m.photo());
      const { media_id } = await ok(p.post(`/v1/cases/${id}/evidence/upload-url`, { content_type, size: body.length }, who.token));
      h.storage.objects.set(incomingKey(media_id as Uuid), { body, contentType: 'application/octet-stream' });
      return media_id as Uuid;
    },
    /** The scanner has passed everything sent so far. */
    scanned: () => db().update(schema.uploads).set({ status: 'ready', storageKey: sql`'case_evidence/' || id` }).where(eq(schema.uploads.status, 'processing')),
    evidence: (id: Uuid, who: User, body: object = { note: 'The kitchen is missing.' }) => p.post(`/v1/cases/${id}/evidence`, body, who.token),
    ask: (d: Dispute, who: User, working_days = 2) => p.post(`/v1/ops/cases/${d.id}/evidence-requests`, { user_id: who.id, what: 'Send the tenancy agreement.', working_days }, d.ngozi.token),
    /** Nobody confirms, and the system opens a case on day 4. */
    async unconfirmed(who?: 'renter' | 'owner'): Promise<Dispute> {
      const r = await m.due(m.directPayable());
      if (who) await ok(m.confirm(r, who));
      h.clock.set('2027-01-19T08:00:00Z');
      await m.s().due.remind();
      return c.staffed(r, (await c.onDeal(r.dealId))[0]!.id);
    },
    /** For the rest of this test only. */
    async during(key: ConfigKey, value: unknown): Promise<void> {
      const usual = await h.ctx.config.getConfig(key, h.clock.now());
      const from = async (v: unknown) => { // dated before every deal here, because each new deal sets the clock back to its start
        await db().insert(schema.configValues).values({ key, value: v, effectiveFrom: new Date(Date.parse('2026-12-13T00:00:00Z') + 1_000 * ++configured), setBy: BOOTSTRAP, approvedBy: BOOTSTRAP });
        await h.ctx.config.refresh();
      };
      await from(value);
      onTestFinished(() => from(usual));
    },
    jobs: () => c.cs().deadlines(),
    windowed: async (startsAt: string, endedAt: string) => { const id = newId(); await db().insert(schema.systemWindows).values({ id, status: 'maintenance', startsAt: new Date(startsAt), endedAt: new Date(endedAt), reason: 'test' }); return id; },
    /** A home big enough that the renter pays exactly this. */
    costing: (naira: number, extraKobo = 0) => m.payable(m.direct({ annualRent: (naira - 100_000) * 100, cautionDeposit: 10_000_000 + extraKobo } as never).then((x) => m.priced(x, naira - 100_000))),
  };
  return c;
};
export type Cases = ReturnType<typeof useCases>;

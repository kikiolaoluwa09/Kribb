import { and, eq } from 'drizzle-orm';
import type { Uuid } from '../../src/contracts/index.js';
import type { ConfigKey } from '../../src/platform/config/index.js';
import { termsModule } from '../../src/modules/terms/index.js';
import { createServices } from '../../src/modules/terms/services.js';
import { schema } from '../../src/platform/db/index.js';
import { BOOTSTRAP } from '../../src/platform/db/seed.js';
import type { HarnessOptions } from './harness.js';
import { offerBody, useRooms } from './rooms.js';

interface Room { dealId: Uuid; renter: { id: Uuid; token: string }; owner: { id: Uuid; token: string } }
type HomeSet = Parameters<ReturnType<typeof useRooms>['direct']>[0];

/** Deals taken to an accepted price and beyond, with the real terms. The landlord's payout account is a stand-in until 05. */
export const useTerms = (o: HarnessOptions = {}) => {
  const t = useRooms({ more: [termsModule], ...o });
  const { h, p, ok, db } = t;
  const s = {
    ...t,
    terms: () => createServices(h.ctx),
    version: async (dealId: Uuid, version: number) => (await db().select().from(schema.termsVersions).where(and(eq(schema.termsVersions.dealId, dealId), eq(schema.termsVersions.version, version))))[0]!,
    versions: async (dealId: Uuid) => (await db().select().from(schema.termsVersions).where(eq(schema.termsVersions.dealId, dealId)).orderBy(schema.termsVersions.version)).map((x) => `${x.version} ${x.status}`),
    /** Offered by the renter and accepted by the landlord. */
    async priced<R extends Room>(room: R, naira = 2_400_000): Promise<R> {
      const { bid } = await ok(p.post(`/v1/deals/${room.dealId}/bids`, offerBody(naira), room.renter.token));
      await ok(p.post(`/v1/deals/${room.dealId}/bids/${bid.id}/accept`, {}, room.owner.token));
      await s.ready(room.dealId, 1);
      return room;
    },
    ready: (dealId: Uuid, version: number) => s.terms().agreements.prepare(dealId, version),
    answer: (dealId: Uuid, version: number, what: 'approve' | 'reject' | 'agree' | 'decline', token: string, more: { key?: string; headers?: Record<string, string> } = {}) => p.post(`/v1/deals/${dealId}/terms/${version}/${what}`, {}, token, more),
    async change(room: Room, body: object, version?: number) { return p.send('PUT', `/v1/deals/${room.dealId}/terms`, { token: room.owner.token, body, headers: { 'if-match': String(version ?? (await t.deal(room.dealId)).version) } }); },
    propose: (room: Room, body: object) => p.post(`/v1/deals/${room.dealId}/terms/proposals`, body, room.renter.token),
    page: async (dealId: Uuid, version: number, token: string): Promise<Record<string, any>> => (await ok(p.get(`/v1/deals/${dealId}/terms/${version}`, token))) as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
    async pending(set?: HomeSet) { return s.priced(await t.direct(set)); },
    async pendingWithAgent(set?: HomeSet) { return s.priced(await t.withAgent(set)); },
    async approved<R extends Room>(room: Promise<R> | R): Promise<R> { const r = await room; h.world.payoutAccountActive = true; await ok(s.answer(r.dealId, 1, 'approve', r.owner.token)); return r; },
    async agreed<R extends Room>(room: Promise<R> | R): Promise<R> { const r = await s.approved(room); await ok(s.answer(r.dealId, 1, 'agree', r.renter.token)); return r; },
    /** A config value from now on, approved by two people as 12 will have it. */
    async configure(key: ConfigKey, value: unknown) {
      await db().insert(schema.configValues).values({ key, value, effectiveFrom: h.clock.now(), setBy: BOOTSTRAP, approvedBy: BOOTSTRAP });
      await h.ctx.config.refresh();
    },
  };
  return s;
};

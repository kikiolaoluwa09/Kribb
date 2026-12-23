import { eq } from 'drizzle-orm';
import type { Uuid } from '../../src/contracts/index.js';
import type { KribbModule } from '../../src/context.js';
import { dealRoomModule } from '../../src/modules/deal-room/index.js';
import { createServices } from '../../src/modules/deal-room/services.js';
import { schema } from '../../src/platform/db/index.js';
import type { HarnessOptions } from './harness.js';
import { useHomes } from './homes.js';
import type { Sent } from './people.js';

export const PITCH = 'I have let twelve homes on this street and can show yours every day.';
/** The clock starts on 14 December 2026. */
export const offerBody = (naira: number, more: object = {}) => ({ annual_rent: naira * 100, move_in_on: '2027-01-15', reply_within_hours: 48, ...more });
export const WEDNESDAY = '2026-12-16T10:00:00.000Z';
type User = { id: Uuid; token: string };
type HomeSet = NonNullable<Parameters<ReturnType<typeof useHomes>['live']>[1]>;

/** Homes with the real mandates, deals, bids and visits on top. */
export const useRooms = ({ more = [], ...o }: HarnessOptions & { more?: KribbModule[] } = {}) => {
  const t = useHomes({ more: [dealRoomModule, ...more], ...o });
  const { p, h, db } = t;
  const ok = async (sent: Promise<Sent>) => { const r = await sent; if (r.status >= 400) throw new Error(JSON.stringify(r.body)); return r.body; }; // eslint-disable-line @typescript-eslint/no-unsafe-return
  const r = {
    ...t, ok,
    room: () => createServices(h.ctx),
    async verified(): Promise<User> { const u = await t.user('agent'); await t.approve({ type: 'user', id: u.id }, 'identity'); await t.approve({ type: 'user', id: u.id }, 'lasrera'); return u; },
    /** A live home that wants an agent. */
    async seeking(set: HomeSet = {}) { const owner = await t.landlord(); return { owner, id: await t.live(owner.id, { showingMode: 'agent', ...set }) }; },
    apply: async (agent: User, listingId: Uuid) => (await ok(p.post(`/v1/listings/${listingId}/applications`, { pitch: PITCH }, agent.token))).id as Uuid,
    async offered(agent: User, home: { owner: User; id: Uuid }, body: object = {}) {
      const id = await r.apply(agent, home.id);
      await ok(p.post(`/v1/applications/${id}/appoint`, { edit_scope: ['photos', 'description'], ...body }, home.owner.token));
      return id;
    },
    /** A home with an agent, through the real endpoints. */
    async managed(set: HomeSet = {}) {
      const [home, agent] = [await r.seeking(set), await r.verified()];
      const mandate = (await ok(p.post(`/v1/applications/${await r.offered(agent, home)}/accept`, {}, agent.token))).mandate;
      return { ...home, agent, mandateId: mandate.id as Uuid };
    },
    /** Shows homes Monday to Saturday, 09:00 to 18:00 in Lagos. */
    async hours(userId: Uuid) { await db().insert(schema.inspectionHours).values([1, 2, 3, 4, 5, 6].map((weekday) => ({ userId, weekday, opens: '09:00', closes: '18:00' }))); },
    /** A visit asked for on Wednesday 16 December, 11:00 in Lagos unless told otherwise. */
    async visit(d: { dealId: Uuid; renter: User }, startsAt = WEDNESDAY) { return (await ok(p.post(`/v1/deals/${d.dealId}/inspections`, { starts_at: startsAt }, d.renter.token))).id as Uuid; },
    act: (id: Uuid, what: string, token: string, body: object = {}) => p.post(`/v1/inspections/${id}/${what}`, body, token),
    /** A deal opened with a question. */
    async asked(home: { id: Uuid }, renter?: User) {
      const by = renter ?? (await t.user('renter'));
      const deal = await ok(p.post(`/v1/homes/${home.id}/deals`, { kind: 'question', message: 'Is it still free?' }, by.token));
      return { renter: by, dealId: deal.id as Uuid };
    },
    /** A home its landlord shows, or its agent, with a renter already asking. */
    async direct(set: HomeSet = {}) { const owner = await t.landlord(); const id = await t.live(owner.id, set); return { owner, id, ...(await r.asked({ id })) }; },
    async withAgent(set: HomeSet = {}) { const home = await r.managed(set); return { ...home, ...(await r.asked(home)) }; },
    deal: async (id: Uuid) => (await db().select().from(schema.deals).where(eq(schema.deals.id, id)))[0]!,
    view: async (id: Uuid, token: string): Promise<Record<string, any>> => (await ok(p.get(`/v1/deals/${id}`, token))) as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
    application: async (id: Uuid) => (await db().select().from(schema.mandateApplications).where(eq(schema.mandateApplications.id, id)))[0]!,
  };
  return r;
};
export type Rooms = ReturnType<typeof useRooms>;

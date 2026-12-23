import { eq } from 'drizzle-orm';
import type { Uuid } from '../../src/contracts/index.js';
import { dealRoomModule } from '../../src/modules/deal-room/index.js';
import { createServices } from '../../src/modules/deal-room/services.js';
import { schema } from '../../src/platform/db/index.js';
import type { HarnessOptions } from './harness.js';
import { useHomes } from './homes.js';
import type { Sent } from './people.js';

export const PITCH = 'I have let twelve homes on this street and can show yours every day.';
type User = { id: Uuid; token: string };
type HomeSet = NonNullable<Parameters<ReturnType<typeof useHomes>['live']>[1]>;

/** Homes with the real mandates, deals, bids and visits on top. */
export const useRooms = (o: HarnessOptions = {}) => {
  const t = useHomes({ more: [dealRoomModule], ...o });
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
    application: async (id: Uuid) => (await db().select().from(schema.mandateApplications).where(eq(schema.mandateApplications.id, id)))[0]!,
  };
  return r;
};
export type Rooms = ReturnType<typeof useRooms>;

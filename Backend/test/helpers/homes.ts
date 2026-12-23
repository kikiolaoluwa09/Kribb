import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import type { Bps, Feature, MandateView, Ports, Role, StaffRole, Uuid } from '../../src/contracts/index.js';
import type { AppContext, KribbModule } from '../../src/context.js';
import { authModule } from '../../src/modules/auth/index.js';
import { listingsModule } from '../../src/modules/listings/index.js';
import { createServices } from '../../src/modules/listings/services.js';
import { addressHash } from '../../src/modules/listings/text.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { ProviderError } from '../../src/adapters/guard.js';
import { FakeMaps } from '../../src/adapters/maps/fake.js';
import { FakeVideo } from '../../src/adapters/video/fake.js';
import { bps } from '../../src/platform/money/index.js';
import { incomingKey } from '../../src/platform/uploads/index.js';
import { until, useHarness, type Harness, type HarnessOptions } from './harness.js';
import { people } from './people.js';

/** The real auth module, for real checks, but with test sessions. */
const authWithTestSessions = (): KribbModule => {
  let mine: AppContext;
  return {
    name: 'auth',
    register(ctx) { mine = Object.create(ctx, { bindPort: { value: (n: keyof Ports, p: never) => { if (n !== 'sessions') ctx.bindPort(n, p); } } }) as AppContext; return authModule.register(mine); },
    routes: (app) => authModule.routes!(app, mine),
  };
};
class ShakyMaps extends FakeMaps {
  down = false;
  tries = 0;
  override async geocode(address: string) { this.tries++; if (this.down) throw new ProviderError('maps', 'unavailable', false); return super.geocode(address); }
}
/** Plans and boosts, until 07 builds them. */
export class Shop {
  limits = new Map<Uuid, number | null>();
  defaultLimit: number | null = 1_000;
  features = new Map<Uuid, Set<Feature>>();
  boosted: Uuid[] = [];
  /** What a landlord's plan is, and what it charges on a home they let themselves. */
  plans = new Map<Uuid, { plan: string; bps: Bps }>();
  give(user: Uuid, ...f: Feature[]) { this.features.set(user, new Set(f)); }
  readonly module: KribbModule = {
    name: 'test-shop',
    register: (ctx) => {
      ctx.bindPort('entitlements', {
        planFor: async (id) => ({ plan: this.plans.get(id)?.plan ?? 'test_plan', endsAt: null, limits: { live_listings: this.limits.has(id) ? this.limits.get(id)! : this.defaultLimit, boosts_per_30d: 0, refresh_slots: 0, seats: 0 } }),
        directFeeBps: async (id) => this.plans.get(id)?.bps ?? bps(400),
        can: async (id, f) => (this.features.get(id)?.has(f) ? { allowed: true } : { allowed: false, cheapestPlan: 'x' }),
      });
      ctx.bindPort('sponsored', { boostedIds: async () => this.boosted, activeBoosts: async (ids) => new Set(ids.filter((i) => this.boosted.includes(i))) });
    },
  };
}
type ListingSet = Partial<typeof schema.listings.$inferInsert>;

/** `more`: modules under test on top of auth and listings. */
export const useHomes = ({ more = [], ...o }: HarnessOptions & { more?: KribbModule[] } = {}) => {
  const shop = new Shop();
  let video: FakeVideo | undefined;
  const maps = new ShakyMaps();
  const h: Harness = useHarness({
    http: true, workers: true, modules: [authWithTestSessions(), listingsModule, ...more, shop.module], ...o,
    fakes: { maps, get video() { return (video ??= new FakeVideo({ now: () => h.clock.now() })); }, ...o.fakes },
  });
  const p = people(h);
  const db = () => h.ctx.db.primary;
  let area: Uuid | undefined;
  const t = {
    h, p, shop, db, maps, video: () => video!,
    user: async (role: Role) => { const id = await h.make.user(role); return { id, token: h.sessions.user(id, role) }; },
    staff: async (role: StaffRole = 'listing_reviewer') => { const id = await h.make.staff([role]); return { id, token: h.sessions.staff(id, [role]) }; },
    async approve(subject: { type: 'user' | 'listing'; id: Uuid }, kind: string): Promise<Uuid> {
      const id = newId();
      await db().insert(schema.verificationChecks).values({ id, subjectType: subject.type, subjectId: subject.id, kind, status: 'approved', checkedAt: h.clock.now(), createdAt: h.clock.now() });
      return id;
    },
    /** A landlord whose identity has been checked. */
    async landlord() { const u = await t.user('landlord'); await t.approve({ type: 'user', id: u.id }, 'identity'); return u; },
    /** An area of its own, so other tests' homes stay out of the results. */
    async newArea(name = `Area ${newId()}`) { const id = newId(); await db().insert(schema.areas).values({ id, name, lga: 'Eti-Osa' }); return id; },
    async area() { return (area ??= (await db().select().from(schema.areas).where(sql`name = 'Lekki Phase 1'`).limit(1))[0]!.id); },
    photo: (width = 1_200, height = 900) => sharp({ create: { width, height, channels: 3, background: '#2a6' } }).jpeg().toBuffer(),
    async draft(token: string, more: object = {}): Promise<Uuid> {
      const r = await p.post('/v1/listings', {
        title: 'Bright flat near the park', description: 'Quiet street.', features: ['parking'], bedrooms: 2, bathrooms: 2, annual_rent: 240_000_000, caution_deposit: 10_000_000, private_minimum: 211_111_100,
        address_line: '14 Admiralty Way', area_id: await t.area(), pin: { lat: 6.4478, lng: 3.4723 }, showing_mode: 'direct', ...more,
      }, token);
      if (r.status !== 201) throw new Error(JSON.stringify(r.body));
      return r.body.id as Uuid;
    },
    /** Sends a file the way the app does. `finish` says it was sent. */
    async send(token: string, id: Uuid, body: Record<string, unknown>, bytes: Buffer) {
      const r = await p.post(`/v1/listings/${id}/media/upload-url`, { size: bytes.length, ...body }, token);
      if (r.status !== 201) throw new Error(JSON.stringify(r.body));
      h.storage.objects.set(incomingKey(r.body.media_id as Uuid), { body: bytes, contentType: 'application/octet-stream' });
      return r.body.media_id as Uuid;
    },
    get: (token: string, id: Uuid) => p.send('GET', `/v1/listings/${id}`, { token }),
    patch: async (token: string, id: Uuid, body: object, version?: number) => p.send('PATCH', `/v1/listings/${id}`, { token, body, headers: { 'if-match': String(version ?? (await t.row(id)).version) } }),
    row: async (id: Uuid) => (await db().select().from(schema.listings).where(sql`id = ${id}`))[0]!,
    async readyPhotos(id: Uuid, n = 5): Promise<Uuid[]> {
      const rows = Array.from({ length: n }, (_, position) => ({ id: newId(), listingId: id, kind: 'photo', storageKey: `public/listing_photo/${newId()}`, roomLabel: `Room ${position}`, position, status: 'ready', width: 1200, height: 900 }));
      if (n > 0) await db().insert(schema.listingMedia).values(rows);
      return rows.map((r) => r.id);
    },
    /** Photos and approved documents, without the uploads. */
    async complete(id: Uuid) {
      const photos = await t.readyPhotos(id);
      const row = await t.row(id);
      for (const kind of ['ownership', 'landlord_id', 'utility_bill']) {
        const mediaId = newId();
        await db().insert(schema.uploads).values({ id: mediaId, ownerId: row.ownerId, purpose: 'listing_document', contentType: 'application/pdf', sizeBytes: 1, status: 'ready', storageKey: `listing_document/${mediaId}.pdf`, createdAt: h.clock.now() });
        await db().insert(schema.listingDocuments).values({ mediaId, listingId: id, kind, issuedOn: '2026-12-01', addressHash: addressHash(row.addressLine!, row.areaId!), checkId: await t.approve({ type: 'listing', id }, kind), createdAt: h.clock.now() });
      }
      return photos;
    },
    /** Live, past early access and complete, without going through review. */
    async live(ownerId: Uuid, set: ListingSet = {}): Promise<Uuid> {
      const now = h.clock.now();
      const areaId = await t.area();
      const id = await h.make.listing(ownerId, { showingMode: 'direct', title: 'Bright flat near the park', features: ['parking'], areaId, addressLine: '14 Admiralty Way', searchText: 'Lekki Phase 1 Eti-Osa Admiralty Way', publicPin: sql`ST_SetSRID(ST_MakePoint(3.4745, 6.4492), 4326)::geography`, pin: sql`ST_SetSRID(ST_MakePoint(3.4723, 6.4478), 4326)::geography`, approvedAt: now, publishedAt: now, refreshedAt: now, availabilityConfirmedAt: now, checks: ['identity', 'landlord_id', 'ownership', 'utility_bill'], ...set } as ListingSet);
      await t.complete(id);
      await h.ctx.db.tx(async (tx) => { const { store } = t.services(); await store.snapshot(tx, await store.lock(tx, id)); });
      return id;
    },
    mandate(listingId: Uuid, landlordId: Uuid, agentId: Uuid, editScope: MandateView['editScope'] = ['photos', 'description', 'features'], commissionBps: Bps = bps(1000), commissionPayer: 'renter' | 'landlord' = 'renter') {
      h.world.mandate = { id: newId(), listingId, agentId, landlordId, commissionBps, commissionPayer, editScope, startsOn: '2026-12-01', endsOn: '2027-12-01' };
      h.world.activeListings = [listingId];
      return h.world.mandate;
    },
    async prefer(userId: Uuid, set: Partial<typeof schema.renterProfiles.$inferInsert>) { await db().insert(schema.renterProfiles).values({ userId, ...set }).onConflictDoUpdate({ target: schema.renterProfiles.userId, set }); },
    events: async (type: string, listingId?: Uuid) => (await db().select().from(schema.domainEvents).where(sql`type = ${type} ${listingId ? sql`AND aggregate_id = ${listingId}` : sql``}`).orderBy(schema.domainEvents.id)).map((e) => ({ ...e, payload: e.payload as Record<string, any> })), // eslint-disable-line @typescript-eslint/no-explicit-any
    audits: async (id: Uuid) => (await db().select().from(schema.auditLog).where(sql`entity_id = ${id}`)).map((a) => a.action),
    /** The module's own services, to run a scheduled job at a chosen moment. */
    services: () => createServices(h.ctx),
    settled: () => until(async () => (await db().select({ id: schema.domainEvents.id }).from(schema.domainEvents).where(sql`dispatched_at IS NULL`)).length === 0),
  };
  return t;
};
export type Homes = ReturnType<typeof useHomes>;

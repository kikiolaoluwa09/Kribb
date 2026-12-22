import { eq, sql } from 'drizzle-orm';
import type { DealStatus, Kobo, Role, StaffRole, Uuid } from '../../src/contracts/index.js';
import { schema, type Db } from '../../src/platform/db/index.js';
import { sha256 } from '../../src/platform/crypto/index.js';
import { newId } from '../../src/platform/ids.js';
import { kobo } from '../../src/platform/money/index.js';
import { WORKED_DEAL } from '../fixtures/worked-deal.js';

/** Rows with sensible defaults. Phones are placeholders here; use ctx.crypto when a test reads them. */
export const createFactories = (db: Db) => {
  const at = new Date('2026-12-14T09:00:00Z');
  const f = {
    async user(role: Role | Role[] = 'renter', set: Partial<typeof schema.users.$inferInsert> = {}): Promise<Uuid> {
      const id = newId();
      await db.primary.insert(schema.users).values({ id, phoneEnc: Buffer.from('x'), phoneHash: sha256(id), firstName: 'Test', lastName: 'Person', roles: [role].flat(), termsVersion: '1', privacyVersion: '1', createdAt: at, ...set });
      return id;
    },
    async staff(roles: StaffRole[] = ['case_reviewer']): Promise<Uuid> {
      const id = newId();
      await db.primary.insert(schema.staffUsers).values({ id, email: `${id}@example.com`, roles, status: 'active' });
      return id;
    },
    async listing(ownerId: Uuid, set: Partial<typeof schema.listings.$inferInsert> = {}): Promise<Uuid> {
      const id = newId();
      const areaId = newId();
      await db.primary.insert(schema.areas).values({ id: areaId, name: 'Lekki Phase 1', lga: 'Eti-Osa' });
      const point = sql`ST_SetSRID(ST_MakePoint(3.47, 6.44), 4326)::geography`;
      await db.primary.insert(schema.listings).values({ id, ownerId, status: 'live', showingMode: 'agent', title: 'Flat', bedrooms: 2, bathrooms: 2, annualRent: WORKED_DEAL.annualRent, cautionDeposit: WORKED_DEAL.cautionDeposit, addressLine: '1 Example Close', areaId, pin: point, publicPin: point, createdAt: at, ...set });
      return id;
    },
    /** A deal already in `status`, with its participants. Bypasses the state machine on purpose. */
    async deal(status: DealStatus, set: Partial<typeof schema.deals.$inferInsert> = {}): Promise<{ id: Uuid; renterId: Uuid; landlordId: Uuid; agentId: Uuid | null; listingId: Uuid }> {
      const renterId = set.renterId ?? (await f.user('renter'));
      const landlordId = set.landlordId ?? (await f.user('landlord'));
      const agentId = set.agentId === undefined ? await f.user('agent') : set.agentId;
      const listingId = set.listingId ?? (await f.listing(landlordId));
      const id = newId();
      await db.primary.insert(schema.deals).values({ id, reference: `TEST-${id}`, status, createdAt: at, ...set, renterId, landlordId, agentId, listingId });
      await db.primary.insert(schema.dealParticipants).values([
        { dealId: id, userId: renterId, role: 'renter' }, { dealId: id, userId: landlordId, role: 'landlord' }, ...(agentId ? [{ dealId: id, userId: agentId, role: 'agent' }] : []),
      ]);
      return { id, renterId, landlordId, agentId, listingId };
    },
    async payment(dealId: Uuid, payerId: Uuid, amount: Kobo = kobo(100_000), status = 'confirmed'): Promise<Uuid> {
      const id = newId();
      await db.primary.insert(schema.payments).values({ id, purpose: 'deal', dealId, payerId, amount, method: 'bank_transfer', status, partner: 'fake', idempotencyKey: id, createdAt: at });
      return id;
    },
    async endAccess(dealId: Uuid, userId: Uuid) {
      await db.primary.update(schema.dealParticipants).set({ accessEndedAt: at }).where(sql`${eq(schema.dealParticipants.dealId, dealId)} AND ${eq(schema.dealParticipants.userId, userId)}`);
    },
  };
  return f;
};
export type Factories = ReturnType<typeof createFactories>;

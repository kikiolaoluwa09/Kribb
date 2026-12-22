import { sql } from 'drizzle-orm';
import type { Crypto } from '../crypto/index.js';
import { CONFIG_SEED } from '../config/seed.js';
import { newId } from '../ids.js';
import { naira } from '../money/index.js';
import { addDays, lagosDate, lagosDayAt, type Clock } from '../time/index.js';
import { q, schema, type Db } from './index.js';

/** Not a staff account. Marks values set and approved by this file at first install. */
export const BOOTSTRAP = '00000000-0000-7000-8000-000000000001';
const CONFIG_FROM = new Date('2026-01-01T00:00:00Z');

const AREAS: readonly (readonly [name: string, lga: string])[] = [
  ['Lekki Phase 1', 'Eti-Osa'], ['Lekki Phase 2', 'Eti-Osa'], ['Ikoyi', 'Eti-Osa'], ['Victoria Island', 'Eti-Osa'], ['Ajah', 'Eti-Osa'], ['Chevron', 'Eti-Osa'],
  ['Sangotedo', 'Ibeju-Lekki'], ['Yaba', 'Lagos Mainland'], ['Ebute Metta', 'Lagos Mainland'], ['Surulere', 'Surulere'], ['Ikeja GRA', 'Ikeja'],
  ['Maryland', 'Ikeja'], ['Ogba', 'Ikeja'], ['Gbagada', 'Kosofe'], ['Magodo', 'Kosofe'], ['Ogudu', 'Kosofe'], ['Festac', 'Amuwo-Odofin'], ['Ikorodu', 'Ikorodu'],
];
/**
 * Fixed-date and Easter-based Nigerian public holidays. The Muslim holidays follow the moon and are declared by the
 * government shortly before, so staff add them once announced (docs/handoff.md).
 */
const HOLIDAYS: readonly (readonly [day: string, name: string])[] = [
  ['2026-12-25', 'Christmas Day'], ['2026-12-26', 'Boxing Day'],
  ['2027-01-01', 'New Year’s Day'], ['2027-03-26', 'Good Friday'], ['2027-03-29', 'Easter Monday'], ['2027-05-01', 'Workers’ Day'], ['2027-06-12', 'Democracy Day'],
  ['2027-10-01', 'Independence Day'], ['2027-12-25', 'Christmas Day'], ['2027-12-26', 'Boxing Day'],
  ['2028-01-01', 'New Year’s Day'], ['2028-04-14', 'Good Friday'], ['2028-04-17', 'Easter Monday'], ['2028-05-01', 'Workers’ Day'], ['2028-06-12', 'Democracy Day'],
  ['2028-10-01', 'Independence Day'], ['2028-12-25', 'Christmas Day'], ['2028-12-26', 'Boxing Day'],
];

/** Needed everywhere, production included. Never overwrites a value that already exists. */
export const seedReference = (db: Db): Promise<void> => db.tx(async (tx) => {
  await q(tx).insert(schema.configValues).values(Object.entries(CONFIG_SEED).map(([key, value]) => ({
    key, value: sql`${JSON.stringify(value)}::jsonb`, effectiveFrom: CONFIG_FROM, setBy: BOOTSTRAP, approvedBy: BOOTSTRAP,
  }))).onConflictDoNothing();
  await q(tx).insert(schema.holidays).values(HOLIDAYS.map(([day, name]) => ({ day, name }))).onConflictDoNothing();
  const existing = await q(tx).select({ id: schema.areas.id }).from(schema.areas).limit(1);
  if (existing.length === 0) await q(tx).insert(schema.areas).values(AREAS.map(([name, lga]) => ({ id: newId(), name, lga })));
});

/** The people on the design canvas. All made up, with numbers nobody can be reached on. */
export const DEMO = {
  chidi: '01900000-0000-7000-8000-000000000001', femi: '01900000-0000-7000-8000-000000000002', tunde: '01900000-0000-7000-8000-000000000003',
  ngozi: '01900000-0000-7000-8000-000000000004', brightkey: '01900000-0000-7000-8000-000000000005', flat: '01900000-0000-7000-8000-000000000006',
} as const;

export const seedDemo = (d: { db: Db; crypto: Crypto; clock: Clock }): Promise<void> => d.db.tx(async (tx) => {
  const now = d.clock.now();
  const person = async (id: string, firstName: string, lastName: string, roles: string[], phone: string) => {
    const { enc, hash } = await d.crypto.encryptPhone(phone);
    return { id, firstName, lastName, roles, phoneEnc: enc, phoneHash: hash, termsVersion: '2026-01', privacyVersion: '2026-01', createdAt: now };
  };
  await q(tx).insert(schema.users).values([
    await person(DEMO.chidi, 'Chidi', 'Okafor', ['renter'], '08000000001'),
    await person(DEMO.femi, 'Femi', 'Adeyemi', ['landlord'], '08000000002'),
    await person(DEMO.tunde, 'Tunde', 'Bello', ['agent'], '08000000003'),
  ]).onConflictDoNothing();
  await q(tx).insert(schema.agencies).values({ id: DEMO.brightkey, name: 'Brightkey Homes', ownerId: DEMO.tunde }).onConflictDoNothing();
  await q(tx).insert(schema.agentProfiles).values({ userId: DEMO.tunde, about: 'Lettings across Lekki and Ikoyi.', agencyId: DEMO.brightkey, yearsLetting: 8 }).onConflictDoNothing();
  await q(tx).insert(schema.staffUsers).values({ id: DEMO.ngozi, email: 'ngozi.eze@example.com', roles: ['case_reviewer'], status: 'active' }).onConflictDoNothing();
  const checks = await q(tx).select({ id: schema.verificationChecks.id }).from(schema.verificationChecks).limit(1);
  if (checks.length === 0) {
    await q(tx).insert(schema.verificationChecks).values([DEMO.chidi, DEMO.femi, DEMO.tunde].map((subjectId) => ({
      id: newId(), subjectType: 'user', subjectId, kind: 'identity', status: 'approved', checkedAt: now,
    })).concat({ id: newId(), subjectType: 'user', subjectId: DEMO.tunde, kind: 'lasrera', status: 'approved', checkedAt: now }));
  }
  const point = (lng: number, lat: number) => sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
  await q(tx).insert(schema.listings).values({
    id: DEMO.flat, ownerId: DEMO.femi, status: 'live', showingMode: 'agent', title: 'Two-bedroom flat in Lekki Phase 1', bedrooms: 2, bathrooms: 2,
    annualRent: naira(2_400_000), cautionDeposit: naira(100_000), availableFrom: lagosDate(addDays(now, 14)), addressLine: '1 Example Close, Lekki Phase 1',
    areaId: sql`(SELECT id FROM core.areas WHERE name = 'Lekki Phase 1' LIMIT 1)`, pin: point(3.4723, 6.4478), publicPin: point(3.4745, 6.4492),
    description: 'Bright two-bedroom flat with parking and steady water.', features: ['parking', 'water'], shareSlug: 'lekki-phase-1-two-bed',
    approvedAt: lagosDayAt(lagosDate(now)), publishedAt: now, refreshedAt: now, availabilityConfirmedAt: now, currentVersion: 1, createdAt: now,
  }).onConflictDoNothing();
  await q(tx).insert(schema.listingVersions).values({ listingId: DEMO.flat, version: 1, snapshot: { title: 'Two-bedroom flat in Lekki Phase 1', annual_rent: naira(2_400_000), caution_deposit: naira(100_000) }, publishedAt: now }).onConflictDoNothing();
});

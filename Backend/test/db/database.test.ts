import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { q } from '../../src/platform/db/index.js';
import { migrateDatabase } from '../../src/platform/db/migrate.js';
import { DEMO, seedDemo, seedReference } from '../../src/platform/db/seed.js';
import { newId, references } from '../../src/platform/ids.js';
import { kobo, naira } from '../../src/platform/money/index.js';
import { useHarness } from '../helpers/harness.js';

const h = useHarness();
let owner: pg.Client;
beforeAll(async () => { owner = new pg.Client({ connectionString: h.database.ownerUrl }); await owner.connect(); });
afterAll(() => owner.end());
const at = new Date('2026-12-14T09:00:00Z');

type Line = [account: string, direction: 'debit' | 'credit', amount: number];
const post = (lines: Line[]) => h.ctx.db.tx(async (tx) => {
  const journalId = newId();
  await q(tx).insert(schema.journals).values({ id: journalId, kind: 'test', idempotencyKey: journalId, createdAt: at });
  await q(tx).insert(schema.ledgerEntries).values(lines.map(([account, direction, amount]) => ({ id: newId(), journalId, account, direction, amount: kobo(amount), createdAt: at })));
});
const message = async (work: Promise<unknown>): Promise<string> => work.then(() => 'succeeded', (e: Error) => `${e.message} ${(e.cause as Error | undefined)?.message ?? ''}`);

describe('append-only tables', () => {
  const tables = ['money.ledger_entries', 'money.journals', 'money.partner_events', 'ops.audit_log'];
  beforeAll(async () => {
    await post([['a', 'debit', 1], ['b', 'credit', 1]]);
    await h.ctx.db.primary.insert(schema.partnerEvents).values({ id: newId(), partner: 'p', eventId: 'e', type: 't', payload: {}, signatureOk: true });
    await h.ctx.db.tx((tx) => h.ctx.audit(tx, { actor: { type: 'system', job: 'x' }, action: 'a', entity: { type: 't', id: null } }));
  });
  for (const t of tables) {
    const column = t === 'ops.audit_log' ? 'action' : t === 'money.partner_events' ? 'type' : t === 'money.journals' ? 'kind' : 'memo';
    for (const [name, statement] of [['UPDATE', `UPDATE ${t} SET ${column} = 'x'`], ['DELETE', `DELETE FROM ${t}`], ['TRUNCATE', `TRUNCATE ${t} CASCADE`]] as const) {
      it(`[R14][R15] ${name} on ${t} fails for the app role by grant, and for the owner by trigger`, async () => {
        expect(await message(h.ctx.db.primary.execute(sql.raw(statement)))).toContain('permission denied');
        expect(await message(owner.query(statement))).toContain('append-only');
      });
    }
  }
});

describe('ledger', () => {
  it('[R14] an unbalanced journal fails at commit', async () => {
    expect(await message(post([['a', 'debit', 100], ['b', 'credit', 99]]))).toContain('does not balance');
    expect(await message(post([['a', 'debit', 100], ['b', 'credit', 60], ['c', 'credit', 40]]))).toBe('succeeded');
  });
  it('[R1][R2] a deal’s held account can’t go below zero, whatever other deals hold', async () => {
    const [mine, other] = [`held:deal:${newId()}`, `held:deal:${newId()}`];
    await post([['partner:cash', 'debit', 500], [other, 'credit', 500]]);
    await post([['partner:cash', 'debit', 100], [mine, 'credit', 100]]);
    expect(await message(post([[mine, 'debit', 101], ['partner:cash', 'credit', 101]]))).toContain('below zero');
    expect(await message(post([[mine, 'debit', 100], ['partner:cash', 'credit', 100]]))).toBe('succeeded');
  });
});

describe('payments and refunds', () => {
  const refund = (paymentId: string, amount: number, status = 'pending') => {
    const id = newId();
    return h.ctx.db.primary.insert(schema.refunds).values({ id, paymentId, reason: 'late', amount: kobo(amount), status, idempotencyKey: id, createdAt: at }).then(() => id);
  };
  it('refunds can’t exceed the payment, and a failed one frees its amount', async () => {
    const d = await h.make.deal('FUNDED');
    const p = await h.make.payment(d.id, d.renterId, kobo(1000));
    const first = await refund(p, 700);
    expect(await message(refund(p, 301))).toContain('exceed');
    await h.ctx.db.primary.execute(sql`UPDATE money.refunds SET status = 'failed' WHERE id = ${first}`);
    expect(await message(refund(p, 1000))).toBe('succeeded');
  });
  it('two refunds at once can’t exceed it either', async () => {
    const d = await h.make.deal('FUNDED');
    const p = await h.make.payment(d.id, d.renterId, kobo(1000));
    const results = await Promise.allSettled([refund(p, 600), refund(p, 600)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
  it('a refund’s money fields never change and it is never deleted (G-18)', async () => {
    const d = await h.make.deal('FUNDED');
    const id = await refund(await h.make.payment(d.id, d.renterId, kobo(1000)), 10);
    expect(await message(h.ctx.db.primary.execute(sql`UPDATE money.refunds SET amount = 11 WHERE id = ${id}`))).toContain('immutable');
    expect(await message(h.ctx.db.primary.execute(sql`DELETE FROM money.refunds WHERE id = ${id}`))).toContain('never deleted');
  });
  it('a deal has one confirmed payment', async () => {
    const d = await h.make.deal('FUNDED');
    await h.make.payment(d.id, d.renterId);
    expect(await message(h.make.payment(d.id, d.renterId))).toContain('one_confirmed_deal_payment');
  });
});

describe('constraints', () => {
  it('[E13] two deals on one listing can’t both be held', async () => {
    const d = await h.make.deal('AWAITING_PAYMENT');
    for (const s of ['AWAITING_PAYMENT', 'FUNDED', 'SETTLEMENT_EXCEPTION'] as const) expect(await message(h.make.deal(s, { listingId: d.listingId, landlordId: d.landlordId }))).toContain('one_held_deal');
    expect(await message(h.make.deal('NEGOTIATING', { listingId: d.listingId, landlordId: d.landlordId }))).toBe('succeeded');
  });
  it('unknown statuses are refused', async () => { expect(await message(h.make.deal('MADE_UP' as never))).toContain('deals_status_valid'); });
  it('[FR-3.3] a listing is complete unless it is a draft', async () => {
    const o = await h.make.user('landlord');
    expect(await message(h.make.listing(o, { title: null }))).toContain('complete_unless_draft');
    expect(await message(h.make.listing(o, { title: null, status: 'draft' }))).toBe('succeeded');
  });
  it('[FR-4.1] listing statuses are the ones in 6.4 (G-14)', async () => {
    const o = await h.make.user('landlord');
    for (const status of ['rejected', 'on_hold', 'unavailable']) expect(await message(h.make.listing(o, { status })), status).toBe('succeeded');
    expect(await message(h.make.listing(o, { status: 'in_deal' }))).toContain('listings_status_valid');
  });
  it('[FR-9.4] a deal has one active bid', async () => {
    const d = await h.make.deal('NEGOTIATING');
    const bid = (number: number, status: string) => message(h.ctx.db.primary.insert(schema.bids).values({ id: newId(), dealId: d.id, number, side: 'renter', authorId: d.renterId, annualRent: naira(2_000_000), moveInOn: '2027-01-10', status, expiresAt: at }));
    expect(await bid(1, 'active')).toBe('succeeded');
    expect(await bid(2, 'active')).toContain('one_active_bid');
    expect(await bid(2, 'superseded')).toBe('succeeded');
  });
  it('[FR-1.5] only a security case may have no deal, and it names its subject (G-20)', async () => {
    const user = await h.make.user('renter');
    const add = (kind: string, subject: string | null) => message(h.ctx.db.primary.execute(sql`INSERT INTO ops.cases (id, reference, kind, status, subject_user_id) VALUES (${newId()}, ${newId()}, ${kind}, 'awaiting_reply', ${subject})`));
    expect(await add('security', user)).not.toContain('cases_check');
    expect(await add('security', null)).toContain('cases_check');
    expect(await add('dispute', user)).toContain('cases_check');
  });
  it('an agent covers at most six areas', async () => {
    const agent = await h.make.user('agent');
    const areas = await h.ctx.db.primary.select({ id: schema.areas.id }).from(schema.areas).limit(7);
    const add = (n: number) => h.ctx.db.primary.insert(schema.agentAreas).values({ agentId: agent, areaId: areas[n]!.id });
    for (let i = 0; i < 6; i++) await add(i);
    expect(await message(add(6))).toContain('max 6 areas');
  });
  it('active passes in one family never overlap', async () => {
    const userId = await h.make.user('landlord');
    const pass = (from: string, to: string) => h.ctx.db.primary.insert(schema.entitlements).values({ id: newId(), userId, plan: 'plus', planFamily: 'landlord', startsAt: new Date(from), endsAt: new Date(to), limits: {}, status: 'active' });
    await pass('2026-01-01', '2026-02-01');
    expect(await message(pass('2026-01-15', '2026-03-01'))).toContain('exclusion');
    expect(await message(pass('2026-02-01', '2026-03-01'))).toBe('succeeded');
  });
  it('identity documents are never stored', async () => {
    expect(await message(h.ctx.db.primary.insert(schema.verificationChecks).values({ id: newId(), subjectType: 'user', subjectId: newId(), kind: 'identity', status: 'pending', documentKey: 'x' }))).toContain('no_identity_document');
  });
  it('the app role can’t change the schema', async () => { expect(await message(h.ctx.db.primary.execute(sql`CREATE TABLE core.x (id int)`))).toContain('permission denied'); });
});

describe('schema.ts', () => {
  it('matches the migrated database, column for column', async () => {
    const found = await owner.query<{ t: string; c: string; nullable: boolean; type: string }>(`
      SELECT table_schema || '.' || table_name AS t, column_name AS c, is_nullable = 'YES' AS nullable, format_type(a.atttypid, a.atttypmod) AS type
      FROM information_schema.columns JOIN pg_attribute a ON a.attrelid = (table_schema || '.' || table_name)::regclass AND a.attname = column_name
      WHERE table_schema IN ('core', 'money', 'ops')`);
    const tidy = (type: string) => type.toLowerCase().replace('character varying', 'varchar').replace('timestamp with time zone', 'timestamptz').replace('time without time zone', 'time').replace(/ /g, '').replace(',4326)', ')')
      .replace('timestampwithtimezone', 'timestamptz').replace('bigserial', 'bigint');
    const actual = found.rows.map((r) => `${r.t}.${r.c} ${tidy(r.type)}${r.nullable ? '?' : ''}`).sort();
    const declared = Object.values(schema).filter((t) => t instanceof PgTable).flatMap((table) => {
      const c = getTableConfig(table);
      const keys = new Set(c.primaryKeys.flatMap((k) => k.columns.map((x) => x.name)));
      return c.columns.map((x) => `${c.schema}.${c.name}.${x.name} ${tidy(x.getSQLType())}${x.notNull || x.primary || keys.has(x.name) ? '' : '?'}`);
    }).sort();
    expect(declared).toEqual(actual);
  });
  it('migrating again changes nothing', async () => { await migrateDatabase(h.database.ownerUrl); });
});

describe('seeds', () => {
  it('loads the demo people and flat, and can run twice', async () => {
    for (let i = 0; i < 2; i++) { await seedReference(h.ctx.db); await seedDemo(h.ctx); }
    const [flat] = (await h.ctx.db.primary.execute(sql`SELECT annual_rent, caution_deposit, a.name AS area, ST_Distance(pin, public_pin) AS offset_m FROM core.listings l JOIN core.areas a ON a.id = area_id WHERE l.id = ${DEMO.flat}`)).rows;
    expect(flat).toMatchObject({ annual_rent: String(naira(2_400_000)), caution_deposit: String(naira(100_000)), area: 'Lekki Phase 1' });
    expect(Number(flat!['offset_m'])).toBeGreaterThan(200);
    expect(Number(flat!['offset_m'])).toBeLessThan(400);
  });
  it('gives references in the agreed formats', async () => {
    const [deal, c, pass, payout] = await h.ctx.db.tx(async (tx) => [await references.deal(tx, new Date('2026-12-31T23:30:00Z')), await references.case(tx), await references.pass(tx), await references.payout(tx)]);
    expect(deal).toMatch(/^KRB-2027-\d{6}$/); // already 2027 in Lagos
    expect([c, pass, payout]).toEqual([expect.stringMatching(/^KRB-C-\d{4}$/), expect.stringMatching(/^KRB-SUB-\d{5}$/), expect.stringMatching(/^PAY-\d{5}$/)]);
  });
});

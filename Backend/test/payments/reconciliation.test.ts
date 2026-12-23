import { eq, isNull } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { kobo, subtract } from '../../src/platform/money/index.js';
import { usePayments, type PaidRoom } from '../helpers/payments.js';

const m = usePayments();
const { h, p, ok } = m;
const DAY = '2026-12-14';
const items = () => m.db().select().from(schema.reconciliationItems);
const run = async () => { h.clock.set('2026-12-15T04:00:00Z'); await m.s().reconciliation.run(); };
const lastRun = async () => (await m.db().select().from(schema.reconciliationRuns).where(eq(schema.reconciliationRuns.forDate, DAY)))[0]!;
const resolve = (id: string, who: { token: string }, body: object) => p.post(`/v1/ops/reconciliation/items/${id}/resolve`, body, who.token);
const propose = { action: 'propose', reason: 'Checked with the partner', evidence: 'Ticket 1234', correction: { kind: 'none' } };

// Each test has the day to itself. These two tables aren't append-only.
beforeEach(async () => { (Reflect.get(h.partner, 'transactions') as unknown[]).length = 0; await m.float(10_000_000_000); await m.db().delete(schema.reconciliationItems); await m.db().delete(schema.reconciliationRuns); });

describe('the daily run', () => {
  it('[FR-13.3] a day that agrees is matched; partner fees are Kribb’s cost, booked once (J2)', async () => {
    const r = await m.funded(m.directPayable());
    await run();
    expect(await lastRun()).toMatchObject({ status: 'matched', totals: { fees: 200_000 } });
    const after = await m.s().ledger.balance('expense:partner_fees');
    await m.db().delete(schema.reconciliationRuns);
    await run(); // as if the first had died before it was marked finished
    expect([await items(), await m.held(r.dealId)]).toEqual([[], 250_000_000]);
    expect(await m.s().ledger.balance('expense:partner_fees')).toBe(after);
  });
  it('[T28][T31][R5][G-05] a wrong amount stops the deal; two people let it go on from where it was', async () => {
    const r = await m.funded(m.directPayable());
    h.partner.misreport((await m.payment(r.dealId)).partnerRef!, kobo(249_000_000));
    await run();
    const [item] = await items();
    expect(item).toMatchObject({ kind: 'amount_differs', dealId: r.dealId, expected: 250_000_000, actual: 249_000_000 });
    expect(await m.status(r.dealId)).toBe('SETTLEMENT_EXCEPTION');

    const [maker, checker] = [await m.finance(), await m.finance()];
    expect(await ok(resolve(item!.id, maker, propose))).toMatchObject({ status: 'awaiting_approval' });
    expect((await resolve(item!.id, maker, { action: 'approve', reason: 'me too' })).code).toBe('ROLE_NOT_ALLOWED');
    expect(await m.status(r.dealId)).toBe('SETTLEMENT_EXCEPTION');
    expect(await ok(resolve(item!.id, checker, { action: 'approve', reason: 'Seen the ticket' }))).toMatchObject({ status: 'resolved' });
    expect(await m.status(r.dealId)).toBe('FUNDED');
    expect(await m.audits(item!.id)).toEqual(['reconciliation.item_opened', 'reconciliation.resolution_proposed', 'reconciliation.resolution_approved']);
  });
  it('[T28][T31] a stopped deal sends nothing, and catches up when it goes on', async () => {
    const r: PaidRoom = await m.due(m.directPayable());
    h.partner.misreport((await m.payment(r.dealId)).partnerRef!, kobo(1));
    await ok(m.confirm(r, 'renter')); await ok(m.confirm(r, 'owner'));
    await m.s().reconciliation.run(DAY);
    const before = h.partner.moves.length;
    await m.drain(); await m.s().jobs.resume();
    expect(m.moves(before)).toEqual([]);
    const [item] = (await items()).filter((i) => i.dealId === r.dealId);
    const [maker, checker] = [await m.finance(), await m.finance()];
    await ok(resolve(item!.id, maker, propose)); await ok(resolve(item!.id, checker, { action: 'approve', reason: 'ok' }));
    await m.drain(); await m.bankPays();
    expect(await m.status(r.dealId)).toBe('SETTLED');
  });
  it('[R5] lines only one side knows are found, and a correction is a new journal', async () => {
    const ref = h.partner.strayTransaction('transfer', kobo(7_000));
    const r = await m.funded(m.directPayable());
    const mine = (await m.payment(r.dealId)).partnerRef!;
    const list = h.partner.listTransactions.bind(h.partner); const get = h.partner.getCollection.bind(h.partner);
    h.partner.listTransactions = async (d) => (await list(d)).filter((x) => x.ref !== mine);
    h.partner.getCollection = async (x) => ({ ...(await get(x)), ...(x === mine ? { status: 'awaiting_transfer' as const } : {}) });
    await run();
    h.partner.listTransactions = list; h.partner.getCollection = get;
    expect((await items()).map((i) => [i.kind, i.ref]).sort()).toEqual([['missing_at_partner', mine], ['unknown_at_kribb', ref]]);
    const stray = (await items()).find((i) => i.ref === ref)!;
    const [maker, checker] = [await m.finance(), await m.finance()];
    await ok(resolve(stray.id, maker, { ...propose, correction: { kind: 'partner_difference', amount: 7_000, direction: 'partner_has_less' } }));
    expect(await ok(resolve(stray.id, checker, { action: 'reject', reason: 'Which ticket?' }))).toMatchObject({ status: 'open', resolution: null });
    await ok(resolve(stray.id, maker, { ...propose, correction: { kind: 'partner_difference', amount: 7_000, direction: 'partner_has_less' } }));
    await ok(resolve(stray.id, checker, { action: 'approve', reason: 'ok' }));
    const { rows } = await m.db().execute<{ n: number }>(`SELECT count(*)::int AS n FROM money.journals WHERE kind = 'compensation'`);
    expect(rows[0]!.n).toBeGreaterThan(0);
  });
  it('[G-15] money short at the partner is found the same day', async () => {
    await m.funded(m.directPayable());
    const had = (await h.partner.getBalance()).available;
    h.partner.setBalance(subtract(await m.s().ledger.mustHold(), kobo(1)));
    await run();
    h.partner.setBalance(kobo(had));
    expect((await items()).map((i) => i.kind)).toContain('balance_short');
  });
  it('[R28][E23] if the partner starts paying people by itself, payments stop until a person says so', async () => {
    h.partner.automaticPayouts = true;
    await m.s().reconciliation.checkAutomaticPayouts(); await m.s().reconciliation.checkAutomaticPayouts();
    h.partner.automaticPayouts = false;
    const open = await m.db().select().from(schema.systemWindows).where(isNull(schema.systemWindows.endedAt));
    expect(open.map((w) => w.status)).toEqual(['payments_paused']);
    const r = await m.directPayable();
    expect((await m.pay(r)).code).toBe('MAINTENANCE');
    await m.db().delete(schema.systemWindows).where(eq(schema.systemWindows.id, open[0]!.id));
  });
});

it('[E22] events that were kept but never worked through can be run again, by a person, with a reason', async () => {
  const r = await m.directPayable();
  h.partner.confirmPayment(await m.started(r));
  for (const w of h.partner.takeDeliveries()) expect((await p.webhook('/webhooks/payments', w)).statusCode).toBe(200);
  await m.skip();
  expect(await m.status(r.dealId)).toBe('PAYMENT_PROCESSING');
  const staff = await m.finance();
  const by = { type: 'staff' as const, id: staff.id, roles: ['finance_ops' as const], sessionId: crypto.randomUUID() };
  await h.ctx.ports.payments.replayEvents(new Date('2026-12-14T00:00:00Z'), by, 'worker was down');
  await m.drain();
  expect(await m.status(r.dealId)).toBe('FUNDED');
  await h.ctx.ports.payments.replayEvents(new Date('2026-12-14T00:00:00Z'), by, 'again'); // harmless
  await m.drain();
  expect(await m.held(r.dealId)).toBe(250_000_000);
});

import { sql } from 'drizzle-orm';
import { expect, it, onTestFinished } from 'vitest';
import type { Tx } from '../../src/contracts/index.js';
import { usePayments, type PaidRoom } from '../helpers/payments.js';

const m = usePayments();
const { h, p } = m;

class Crash extends Error { override name = 'Crash'; }
const MOVING = ['createCollection', 'release', 'payout', 'refund', 'takeBack'] as const;
/** Stops the process right after its nth commit or its nth call that moved money. */
const machine = () => {
  let [steps, at] = [0, 0];
  const step = () => { if (++steps === at) throw new Crash(); };
  const db = h.ctx.db as { tx: typeof h.ctx.db.tx };
  const tx = db.tx;
  db.tx = async <T>(work: (t: Tx) => Promise<T>) => { const r = await tx.call(h.ctx.db, work); step(); return r as T; };
  for (const name of MOVING) {
    const call = h.partner[name].bind(h.partner) as (...a: unknown[]) => Promise<unknown>;
    Object.assign(h.partner, { [name]: async (...a: unknown[]) => { const r = await call(...a); step(); return r; } });
  }
  onTestFinished(() => { db.tx = tx; for (const name of MOVING) Reflect.deleteProperty(h.partner, name); });
  return { arm: (n: number) => { [steps, at] = [0, n]; }, count: () => steps, fired: () => at > 0 && steps >= at };
};

/** The partner sends a webhook again until it gets a 200. */
const deliver = async () => {
  for (const w of h.partner.takeDeliveries()) for (let i = 0; (await p.webhook('/webhooks/payments', w)).statusCode !== 200; i++) if (i > 5) throw new Error('never accepted');
  await m.drain();
};
const again = async (work: () => Promise<{ status: number }>) => { let last; for (let i = 0; i < 5; i++) { last = await work(); if (last.status < 400) return; h.clock.advance(61_000); /* the dead request's hold on its key lapses */ } throw new Error(JSON.stringify(last)); };
const banks = async () => { for (const ref of h.partner.payoutRefs()) h.partner.finishPayout(ref, 'paid'); await deliver(); };

const FLOWS: { name: string; ends: string; ready: () => Promise<PaidRoom>; run: (r: PaidRoom) => Promise<void> }[] = [
  {
    name: '[AT Payment][R18] starting and confirming a payment', ends: 'FUNDED', ready: () => m.withAgentPayable(),
    run: async (r) => { const key = crypto.randomUUID(); await again(() => m.pay(r, { key })); h.partner.confirmPayment((await m.payment(r.dealId)).partnerRef!); await deliver(); },
  },
  {
    name: '[AT Release][R3][R14] releasing, transferring and paying out', ends: 'SETTLED', ready: () => m.due(m.withAgentPayable()),
    run: async (r) => { for (const who of ['renter', 'owner'] as const) await again(() => m.confirm(r, who)); await m.drain(); await banks(); },
  },
  {
    name: '[E11][T26] moving a failed payout to a new account', ends: 'SETTLED', ready: () => m.released(m.directPayable()),
    run: async (r) => {
      await m.drain();
      for (const ref of h.partner.payoutRefs()) h.partner.finishPayout(ref, 'failed', 'account_closed');
      await deliver();
      await m.db().execute(sql`UPDATE money.payout_accounts SET status = 'replaced' WHERE user_id = ${r.owner.id}`);
      await m.account(r.owner.id);
      for (let i = 0; i < 2; i++) await m.s().jobs.resume().catch((e: unknown) => { if (!(e instanceof Crash)) throw e; });
      await m.drain();
      await banks();
    },
  },
  {
    name: '[FR-13.6][R15] refunding a cancelled deal', ends: 'REFUNDED', ready: () => m.funded(m.directPayable()),
    run: async (r) => {
      const key = crypto.randomUUID();
      await again(() => p.post(`/v1/deals/${r.dealId}/cancellation`, { reason: 'Sold' }, r.owner.token, { key }));
      await m.drain();
      for (const ref of h.partner.refundRefs()) h.partner.finishRefund(ref, 'succeeded');
      await deliver();
    },
  },
];
/** The same words for every deal, so two runs can be compared. */
const books = async (dealId: string) => (await m.db().execute<{ line: string }>(sql`
  SELECT j.kind || ' ' || regexp_replace(e.account, ':[0-9a-f-]{36}', '') || ' ' || e.direction || ' ' || e.amount AS line
  FROM money.ledger_entries e JOIN money.journals j ON j.id = e.journal_id WHERE e.deal_id = ${dealId} ORDER BY 1`)).rows.map((r) => r.line);

it.each(FLOWS)('$name survives a crash after every single step', { timeout: 110_000 }, async (flow) => {
  await m.float(10_000_000_000);
  const outcome = async (crashAt: number) => {
    const r = await flow.ready();
    const before = h.partner.moves.length;
    box.arm(crashAt);
    await flow.run(r);
    const steps = box.count();
    box.arm(0);
    m.partnerIsBack();
    await m.s().jobs.resume(); // the worker is back
    await m.drain();
    await banks();
    return { steps, result: { status: await m.status(r.dealId), books: await books(r.dealId), moves: m.moves(before).sort() } };
  };
  const box = machine();
  const clean = await outcome(0);
  expect(clean.result.status).toBe(flow.ends);
  expect(clean.steps).toBeGreaterThan(3);
  for (let n = 1; n <= clean.steps; n++) expect((await outcome(n)).result, `after step ${n} of ${clean.steps}`).toEqual(clean.result);
  await m.sound();
});

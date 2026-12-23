import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { useCases } from '../helpers/cases.js';

const c = useCases();
const { ok } = c;
const RUNS = 100;
const AT_ONCE = 5;

it('[R3][T16][E10] a case raised at the moment of the second confirmation: exactly one wins, and the ledger agrees', { timeout: 300_000 }, async () => {
  const won = { case: 0, release: 0 };
  for (let run = 0; run < RUNS; run += AT_ONCE) {
    const rooms = [];
    for (let i = 0; i < AT_ONCE; i++) { const r = await c.due(c.directPayable()); await ok(c.confirm(r, 'renter')); rooms.push(r); }
    const answers = await Promise.all(rooms.map(async (r, i) => {
      // The two do different amounts of work before they reach the lock, so the gap between them varies from run to run.
      const gap = (run / AT_ONCE + i) % 10 * 4;
      return Promise.all([sleep(gap).then(() => c.confirm(r, 'owner')), c.raise(r, r.renter)]);
    }));
    await c.drain(); await c.bankPays();
    for (const [i, r] of rooms.entries()) {
      const [confirm, raise] = answers[i]!;
      const cases = await c.onDeal(r.dealId);
      if (raise.status === 201) {
        won.case++;
        expect([confirm.status, confirm.code]).toEqual([409, 'CASE_OPEN']);
        expect([await c.status(r.dealId), await c.held(r.dealId), (await c.transfers(r.dealId)).length, cases.length]).toEqual(['DISPUTED', 250_000_000, 0, 1]);
      } else {
        won.release++;
        expect([confirm.status, raise.code]).toEqual([200, 'STATE_CHANGED']);
        expect([await c.status(r.dealId), await c.held(r.dealId), cases.length]).toEqual(['SETTLED', 0, 0]);
        expect((await c.transfers(r.dealId)).reduce((sum, x) => sum + Number(x.amount), 0)).toBe(250_000_000);
      }
    }
  }
  expect(won.case + won.release).toBe(RUNS);
  expect(Math.min(won.case, won.release), JSON.stringify(won)).toBeGreaterThan(0);
  await c.sound();
});

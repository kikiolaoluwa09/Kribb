import { expect, it } from 'vitest';
import type { Uuid } from '../../src/contracts/index.js';
import { crashMachine } from '../helpers/crash.js';
import { WHY, useCases, type Dispute } from '../helpers/cases.js';

const c = useCases();
const { h, p, ok } = c;
/** Sent again with the same key until it is answered, as the console does. */
const again = async (url: string, body: object, token: string) => {
  const key = crypto.randomUUID();
  for (let i = 0; i < 5; i++) { const r = await p.post(url, body, token, { key }); if (r.status < 400) return r.body as { id: Uuid; approval: string }; h.clock.advance(61_000); }
  throw new Error(`never answered: ${url}`);
};
const deliver = async () => { for (const w of h.partner.takeDeliveries()) for (let i = 0; (await p.webhook('/webhooks/payments', w)).statusCode !== 200; i++) if (i > 5) throw new Error('never accepted'); await c.drain(); };

it.each([{ outcome: 'refund', ends: 'REFUNDED', tags: '[T22]' }, { outcome: 'release', ends: 'SETTLED', tags: '[T21][FR-14.6]' }])('[FR-14.4][R3]$tags deciding a $outcome settles once, whichever step the process dies after', { timeout: 110_000 }, async ({ outcome, ends }) => {
  await c.float(10_000_000_000);
  const run = async (d: Dispute, crashAt: number) => {
    const before = c.moves().length;
    box.arm(crashAt);
    const made = await again(`/v1/ops/cases/${d.id}/decision`, { outcome, reason: WHY }, d.ngozi.token);
    if (made.approval === 'pending') await again(`/v1/ops/decisions/${made.id}/approve`, {}, d.lead.token);
    await c.drain();
    const steps = box.count();
    box.arm(0);
    c.partnerIsBack();
    await c.s().jobs.resume();
    await c.drain();
    for (const ref of h.partner.payoutRefs()) h.partner.finishPayout(ref, 'paid');
    for (const ref of h.partner.refundRefs()) h.partner.finishRefund(ref, 'succeeded');
    await deliver();
    return { steps, result: { status: await c.status(d.r.dealId), held: await c.held(d.r.dealId), decisions: (await c.decisions(d.id)).length, moves: c.moves(before).sort() } };
  };
  const box = crashMachine(h);
  const clean = await run(await c.ready(c.disputed()), 0);
  expect(clean.result).toMatchObject({ status: ends, held: 0, decisions: 1 });
  expect(clean.steps).toBeGreaterThan(2);
  for (let n = 1; n <= clean.steps; n++) expect((await run(await c.ready(c.disputed()), n)).result, `after step ${n} of ${clean.steps}`).toEqual(clean.result);
  await ok(p.get('/v1/ops/cases', (await c.leader()).token));
  await c.sound();
});

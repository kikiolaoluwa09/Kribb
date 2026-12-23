import { expect, it } from 'vitest';
import { DIRECT_DEAL, WORKED_DEAL } from '../fixtures/worked-deal.js';
import { usePayments } from '../helpers/payments.js';

const m = usePayments();
const { h } = m;

it('[AT Payment][AT Release][FR-11.1][FR-13.1][T10][T12][T15][T18][T23][T24] the agent deal comes out to the kobo', async () => {
  await m.float();
  const r = await m.withAgentPayable();
  const before = h.partner.moves.length;
  h.partner.confirmPayment(await m.started(r));
  await m.deliver();
  expect(await m.status(r.dealId)).toBe('FUNDED');
  expect(await m.journal('collect', r.dealId)).toEqual([`partner:balance debit ${WORKED_DEAL.renterPays}`, `held:deal:${r.dealId} credit ${WORKED_DEAL.renterPays}`]);
  expect(await m.listing(r.id)).toBe('unavailable');

  h.clock.set('2027-01-15T08:00:00Z');
  await m.s().due.startDue();
  await m.ok(m.confirm(r, 'renter'));
  await m.drain();
  expect(await m.transfers(r.dealId)).toEqual([]); // one confirmation moves nothing
  await m.ok(m.confirm(r, 'owner'));
  await m.drain();
  expect(await m.journal('release', r.dealId)).toEqual([
    `held:deal:${r.dealId} debit ${WORKED_DEAL.renterPays}`, `payable:landlord:${r.owner.id} credit ${WORKED_DEAL.landlordReceives}`, `payable:agent:${r.agent!.id} credit ${WORKED_DEAL.agentReceives}`,
    'revenue:renter_service_fee credit 4800000', 'revenue:landlord_fee credit 3600000',
  ]);
  expect((await m.transfers(r.dealId)).map((t) => [t.recipientRole, t.amount, t.status])).toEqual([['landlord', 246_400_000, 'created'], ['agent', 24_000_000, 'created'], ['kribb', 8_400_000, 'created']]);
  expect(await m.status(r.dealId)).toBe('SETTLEMENT_PROCESSING');
  await m.bankPays();
  expect([await m.status(r.dealId), await m.listing(r.id), await m.held(r.dealId)]).toEqual(['SETTLED', 'let', 0]);
  expect(m.moves(before)).toEqual(['createCollection', 'release', 'release', 'release', 'payout', 'payout']);
  await m.sound();
});

it.each(DIRECT_DEAL.byPlan)('[R1][FR-13.1] a direct deal on the $plan plan comes out to the kobo', async (plan) => {
  await m.float();
  const room = await m.direct();
  m.shop.plans.set(room.owner.id, { plan: `landlord_${plan.plan}`, bps: plan.feeBps });
  const r = await m.settledDeal(m.payable(m.priced(room)));
  expect((await m.transfers(r.dealId)).map((t) => [t.recipientRole, t.amount])).toEqual([['landlord', plan.landlordReceives], ['kribb', plan.kribbReceives]]);
  expect((await m.payment(r.dealId)).amount).toBe(DIRECT_DEAL.renterPays);
  expect(await m.held(r.dealId)).toBe(0);
  await m.sound();
});

import type { DealView, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { fail } from '../../platform/errors/index.js';
import type { MoveInDue } from './move-in-due.js';
import type { Release } from './release.js';
import type { Store, User } from './store.js';

/** The two confirmations that release the money. This file may ask for a release; the jobs in move-in-due.ts may not. */
export const createMoveIn = (ctx: AppContext, s: { store: Store; due: MoveInDue; release: Release }) => {
  const { store } = s;
  const confirm = async (tx: Tx, actor: User, dealId: Uuid): Promise<DealView> => {
    let deal = await store.lockDeal(tx, dealId);
    await store.authorize(actor, 'move_in.confirm', deal, { tx });
    const mine = actor.role === 'renter' ? 'renterConfirmedAt' : 'landlordConfirmedAt';
    if (deal[mine]) return deal; // twice is harmless, and it can't be withdrawn
    if (deal.status === 'FUNDED') { await s.due.start(tx, deal); deal = await store.deal(dealId, tx); } // MOVE_IN_NOT_DUE before the day
    if (deal.status === 'DISPUTED') throw fail('CASE_OPEN');
    if (deal.status !== 'AWAITING_MOVE_IN_CONFIRMATION') throw fail('STATE_CHANGED', { current_state: deal.status });
    const kinds = await ctx.ports.cases.blockingKinds(dealId, tx);
    if (kinds.some((k) => k !== 'move_in_unconfirmed')) throw fail('CASE_OPEN');

    await ctx.ports.deals.patch(dealId, { [mine]: ctx.clock.now() }, tx);
    await ctx.audit(tx, { actor, action: 'move_in.confirmed', entity: { type: 'deal', id: dealId }, after: { by: actor.role } });
    await store.say(tx, dealId, 'move_in_confirmed', { by: actor.role });
    const other = actor.role === 'renter' ? deal.landlordId : deal.renterId;
    await ctx.emit(tx, { type: 'move_in.confirmed', aggregate: 'deal', aggregateId: dealId, dealId, audience: [other], payload: { deal_id: dealId, by: actor.role as 'renter' | 'landlord' } });
    ctx.telemetry.settlements.inc({ event: 'move_in_confirmed' });
    if (mine === 'renterConfirmedAt' ? deal.landlordConfirmedAt : deal.renterConfirmedAt) {
      if (kinds.length > 0) await ctx.ports.cases.autoCloseMoveInCase(dealId, tx); // G-03: only if nobody has added to it
      await s.release.evaluateRelease(dealId, { kind: 'confirmation' }, tx);
    }
    return store.deal(dealId, tx);
  };
  return { confirm };
};
export type MoveIn = ReturnType<typeof createMoveIn>;

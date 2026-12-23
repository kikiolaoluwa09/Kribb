import type { DealView, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { addDays, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import { system, type Store } from './store.js';

const { moveInNotices } = schema;

/** What the calendar does around a move-in: opens confirmation, reminds, and asks people to look. It never moves money (R4). */
export const createMoveInDue = (ctx: AppContext, s: { store: Store }) => {
  const { store } = s;
  /** T15. Also run when someone confirms before the job has. */
  const start = async (tx: Tx, deal: DealView): Promise<void> => {
    await ctx.transitionDeal(tx, { dealId: deal.id, event: 'move_in_date_reached', actor: system('deals.move_in_start') });
    await store.say(tx, deal.id, 'move_in_due');
    await ctx.emit(tx, { type: 'move_in.due', aggregate: 'deal', aggregateId: deal.id, dealId: deal.id, audience: [deal.renterId, deal.landlordId], payload: { deal_id: deal.id, move_in_on: deal.moveInOn! } });
  };
  const each = async (ids: Uuid[], work: (id: Uuid) => Promise<void>): Promise<void> => {
    for (const id of ids) await work(id).catch((e: unknown) => { ctx.logger.error('move-in job failed for a deal', { deal_id: id, error_name: e instanceof Error ? e.name : typeof e }); store.alert('move_in_job_failed', { dealId: id }); });
  };
  /** deals.move_in_start. Picks up earlier days too, in case a run was missed. */
  const startDue = async (): Promise<void> => {
    await each(await ctx.ports.deals.idsInStatus(['FUNDED'], { moveInBy: lagosDate(ctx.clock.now()) }), (id) => ctx.db.tx(async (tx) => {
      const deal = await store.lockDeal(tx, id);
      if (deal.status === 'FUNDED') await start(tx, deal);
    }));
  };

  /** True the first time only, so running the job again reminds nobody twice. */
  const firstTime = async (tx: Tx, dealId: Uuid, day: number): Promise<boolean> =>
    (await q(tx).insert(moveInNotices).values({ dealId, day, createdAt: ctx.clock.now() }).onConflictDoNothing().returning({ day: moveInNotices.day })).length > 0;
  /** deals.move_in_reminders (G-32): days 1 to 3 remind whoever hasn't confirmed; from day 4 it's a case (T19, E9). */
  const remind = async (): Promise<void> => {
    const now = ctx.clock.now();
    const ids = await ctx.ports.deals.idsInStatus(['AWAITING_MOVE_IN_CONFIRMATION'], { moveInBy: lagosDate(addDays(now, -1)) });
    await each(ids, (id) => ctx.db.tx(async (tx) => {
      const deal = await store.lockDeal(tx, id);
      if (deal.status !== 'AWAITING_MOVE_IN_CONFIRMATION') return;
      const missing = [...(deal.renterConfirmedAt ? [] : [deal.renterId]), ...(deal.landlordConfirmedAt ? [] : [deal.landlordId])];
      const day = [1, 2, 3].find((n) => lagosDate(lagosDayAt(deal.moveInOn!, n)) === lagosDate(now));
      if (missing.length === 0) return;
      if (day) {
        if (await firstTime(tx, id, day)) await ctx.emit(tx, { type: 'move_in.late', aggregate: 'deal', aggregateId: id, dealId: id, audience: missing, payload: { deal_id: id, day } });
        return;
      }
      await escalate(tx, deal);
    }));
  };
  const escalate = async (tx: Tx, deal: DealView): Promise<void> => {
    if ((await ctx.ports.cases.blockingKinds(deal.id, tx)).length > 0) return; // people are already looking at it
    if (!(await firstTime(tx, deal.id, 4))) return;
    const actor = system('deals.move_in_reminders');
    if (!(await store.tryTransition(tx, { dealId: deal.id, event: 'move_in_overdue', actor }))) return;
    const caseId = await ctx.ports.cases.open({ kind: 'move_in_unconfirmed', dealId: deal.id, raisedBy: actor, note: 'The move-in was not confirmed by both people within 3 days.' }, tx);
    await store.say(tx, deal.id, 'move_in_escalated');
    await ctx.emit(tx, { type: 'move_in.escalated', aggregate: 'deal', aggregateId: deal.id, dealId: deal.id, audience: [deal.renterId, deal.landlordId], payload: { deal_id: deal.id, case_id: caseId } });
    ctx.telemetry.settlements.inc({ event: 'move_in_escalated' });
  };
  return { start, startDue, remind };
};
export type MoveInDue = ReturnType<typeof createMoveInDue>;

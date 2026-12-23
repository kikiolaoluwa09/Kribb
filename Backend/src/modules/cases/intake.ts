import { and, eq } from 'drizzle-orm';
import type { Actor, CaseKind, DealView, Role, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { newId, references } from '../../platform/ids.js';
import { system, type Case, type Store, type User } from './store.js';

const { cases: c, caseParties: p, caseMessages: msg, caseEvidence: ev } = schema;
/** A cancellation has its own route, and only the system opens a security case. */
export const RAISABLE = ['listing_mismatch', 'landlord_backed_out', 'move_in_unconfirmed', 'payment', 'other'] as const;
export type SecurityReason = 'not_me' | 'number_change_review' | 'payout_account_stopped';

/** How a case begins, and the one way it ends without staff (G-03). */
export const createIntake = (ctx: AppContext, { store }: { store: Store }) => {
  interface New { kind: CaseKind; raisedBy: Actor; raisedRole: Role | null; subjectUserId?: Uuid }
  const insert = async (tx: Tx, deal: DealView, i: New): Promise<Case> => {
    const now = ctx.clock.now();
    const people = await ctx.ports.deals.parties(deal.id, tx);
    // Everyone but the person who raised it. When the system did, everyone.
    const mustReply = (userId: Uuid) => i.raisedRole === null || i.raisedBy.type !== 'user' || i.raisedBy.id !== userId;
    const [row] = await q(tx).insert(c).values({
      id: newId(), reference: await references.case(tx), dealId: deal.id, subjectUserId: i.subjectUserId ?? null, kind: i.kind, raisedBy: i.raisedBy.type === 'user' || i.raisedBy.type === 'staff' ? i.raisedBy.id : null, raisedRole: i.raisedRole,
      status: 'awaiting_reply', replyDue: await store.workingDays(tx, now, await store.config('case.reply_working_days')), decideBy: await store.workingDays(tx, now, await store.config('case.decide_working_days')),
      heldAmount: await ctx.ports.payments.heldForDeal(deal.id, tx), priority: (await ctx.ports.entitlements.can(deal.landlordId, 'fast_disputes', now)).allowed, createdAt: now,
    }).returning();
    await q(tx).insert(p).values(people.map((x) => ({ caseId: row!.id, userId: x.userId, role: x.role, mustReply: mustReply(x.userId) })));
    await store.audit(tx, i.raisedBy, 'opened', row!, { after: { kind: i.kind, held_amount: row!.heldAmount } });
    await store.say(tx, row!, 'case_opened', { kind: i.kind });
    const about = { aggregate: 'case', aggregateId: row!.id, dealId: deal.id };
    await ctx.emit(tx, { type: 'case.opened', ...about, audience: people.map((x) => x.userId), payload: { case_id: row!.id, deal_id: deal.id, kind: i.kind } });
    await ctx.emit(tx, { type: 'case.reply_due', ...about, audience: people.filter((x) => mustReply(x.userId)).map((x) => x.userId), payload: { case_id: row!.id, deal_id: deal.id, reply_by: row!.replyDue!.toISOString() } });
    store.count('opened', i.kind);
    return row!;
  };

  /** T16. The deal's lock is what makes this and a second confirmation take turns: whichever comes second is refused. */
  const raise = async (tx: Tx, actor: User, dealId: Uuid, i: { kind: (typeof RAISABLE)[number]; description: string }): Promise<Case> => {
    if (!(await ctx.ports.deals.get(dealId, tx))) throw fail('NOT_FOUND');
    await store.authorize(actor, 'case.raise', { id: null, dealId, subjectUserId: null }, { tx });
    const deal = await store.lockDeal(tx, dealId);
    const open = await store.undecidedOn(tx, dealId);
    if (open) throw fail('CASE_OPEN', { case_id: open.id });
    await ctx.transitionDeal(tx, { dealId, event: 'case_raised', actor });
    const row = await insert(tx, deal, { kind: i.kind, raisedBy: actor, raisedRole: actor.role });
    await store.write(tx, row, { type: 'user', id: actor.id }, i.description);
    return row;
  };
  /**
   * CasePort.open, for other modules. The deal stays where it is. If people are already looking at a case on this deal, the news
   * goes into that one: a deal never has two undecided cases, and a card dispute mustn't be lost because of it.
   */
  const open = async (i: { kind: CaseKind; dealId?: Uuid; subjectUserId?: Uuid; raisedBy: Actor; note?: string }, tx: Tx): Promise<Uuid> => {
    if (!i.dealId) {
      if (i.kind !== 'security' || !i.subjectUserId) throw new Error('only a security case has no deal, and it names its subject (G-20)');
      return (await openSecurity(tx, { userId: i.subjectUserId, by: i.raisedBy }))!;
    }
    const deal = await store.lockDeal(tx, i.dealId);
    const already = await store.undecidedOn(tx, i.dealId);
    const row = already ?? (await insert(tx, deal, { kind: i.kind, raisedBy: i.raisedBy, raisedRole: null, ...(i.subjectUserId ? { subjectUserId: i.subjectUserId } : {}) }));
    if (already) await store.audit(tx, i.raisedBy, 'added_to', already, { after: { kind: i.kind } });
    if (i.note) await store.write(tx, row, { type: 'system' }, i.note);
    return row.id;
  };
  /** Null if this event already has its case. Nobody is told: an account in the wrong hands would be warned too. */
  const openSecurity = async (tx: Tx, i: { userId: Uuid; reason?: SecurityReason; sourceId?: Uuid; by: Actor }): Promise<Uuid | null> => {
    const now = ctx.clock.now();
    const [row] = await q(tx).insert(c).values({
      id: newId(), reference: await references.case(tx), kind: 'security', subjectUserId: i.userId, securityReason: i.reason ?? null, sourceId: i.sourceId ?? null, status: 'ready_to_decide',
      decideBy: await store.workingDays(tx, now, await store.config('case.decide_working_days')), createdAt: now,
    }).onConflictDoNothing().returning();
    if (!row) return null;
    await q(tx).insert(p).values({ caseId: row.id, userId: i.userId, role: 'subject', mustReply: false });
    await store.audit(tx, i.by, 'opened', row, { after: { kind: 'security', cause: i.reason ?? null }, evidence: { source_id: i.sourceId ?? null } });
    await ctx.emit(tx, { type: 'case.opened', aggregate: 'case', aggregateId: row.id, audience: [], payload: { case_id: row.id, deal_id: null, kind: 'security' } });
    store.count('opened', 'security');
    return row.id;
  };

  /** G-03: the confirmation arrived after all. Only the system's own case, and only if nobody has said anything in it. */
  const autoClose = async (dealId: Uuid, tx: Tx): Promise<boolean> => {
    const row = await store.undecidedOn(tx, dealId);
    if (row?.kind !== 'move_in_unconfirmed' || row.raisedRole !== null || (await store.standing(row.id, 'decision', tx))) return false;
    const said = await q(tx).select({ id: msg.id }).from(msg).where(and(eq(msg.caseId, row.id), eq(msg.senderType, 'user'))).limit(1);
    const shown = await q(tx).select({ id: ev.id }).from(ev).where(eq(ev.caseId, row.id)).limit(1);
    if (said.length + shown.length > 0) return false;
    const closed = await store.set(tx, row.id, { status: 'closed', closedAt: ctx.clock.now(), closeReason: 'both_confirmed' });
    await store.audit(tx, system('cases.move_in_confirmed'), 'closed', closed, { before: { status: row.status }, after: { status: 'closed' }, reason: 'both_confirmed' });
    await store.say(tx, closed, 'case_closed');
    store.count('closed', row.kind);
    return true;
  };
  return { raise, open, openSecurity, autoClose };
};
export type Intake = ReturnType<typeof createIntake>;

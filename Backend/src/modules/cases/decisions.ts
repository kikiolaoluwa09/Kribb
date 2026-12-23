import { eq } from 'drizzle-orm';
import type { CaseDecisionView, DealView, Kobo, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { ZERO } from '../../platform/money/index.js';
import { addDays } from '../../platform/time/index.js';
import type { CaseClock } from './case-clock.js';
import { isLead, isUndecided, type Case, type Decision, type Outcome, type Staff, type Store } from './store.js';

const { caseDecisions: d } = schema;
/** Why this person can't decide now. The page shows it, and the call is refused for the same reasons. */
export type Blocked = 'no_decision_needed' | 'not_ready' | 'awaiting_approval' | 'on_hold' | 'you_decided' | 'you_approved' | 'not_assigned';

/**
 * Where a person's written decision takes effect. It is the only file here that may reach the settlement port, and no job may
 * import it (R4; test/cases/static.test.ts checks).
 */
export const createDecisions = (ctx: AppContext, { store, clock }: { store: Store; clock: CaseClock }) => {
  const set = async (tx: Tx, id: Uuid, fields: Partial<typeof d.$inferInsert>): Promise<Decision> => (await q(tx).update(d).set(fields).where(eq(d.id, id)).returning())[0]!;
  const read = async (tx: Tx, id: Uuid): Promise<Decision> => (await q(tx).select().from(d).where(eq(d.id, id)))[0]!;
  const heldStill = (x: Decision | null): boolean => x !== null && x.carriedOutAt === null;

  const blocked = (actor: Staff, row: Case, made: Decision[]): Blocked | null => {
    if (row.kind === 'security') return 'no_decision_needed';
    const live = made.filter((x) => x.approvalStatus !== 'rejected');
    const [first, review] = [live.find((x) => x.kind === 'decision'), live.find((x) => x.kind === 'review')];
    if (row.status === 'review_requested') {
      if (first?.decidedBy === actor.id) return 'you_decided';
      if (first?.approvedBy === actor.id) return 'you_approved';
      if (review) return 'awaiting_approval';
    } else {
      if (first?.approvalStatus === 'pending') return 'awaiting_approval';
      if (row.status === 'decided' && heldStill(first ?? null)) return 'on_hold';
      if (row.status !== 'ready_to_decide') return 'not_ready';
    }
    return isLead(actor) || row.assigneeId === actor.id ? null : 'not_assigned';
  };

  /** Everything the partner holds for the deal or, once that has been paid out, everything the renter paid. Never a figure someone typed. */
  const wholeAmount = async (tx: Tx, dealId: Uuid): Promise<Kobo> => {
    const held = await ctx.ports.payments.heldForDeal(dealId, tx);
    return held > ZERO ? held : ((await ctx.ports.terms.agreed(dealId, tx))?.renterTotal ?? ZERO);
  };
  /** G-01: a big one, or a release that one of the two hasn't confirmed. */
  const needsSecond = async (deal: DealView, outcome: Outcome, amount: Kobo): Promise<boolean> => {
    const now = ctx.clock.now();
    if (amount > (await ctx.config.getConfig('money.maker_checker_threshold_kobo', now))) return true;
    return outcome === 'release' && !(deal.renterConfirmedAt && deal.landlordConfirmedAt) && (await ctx.config.getConfig('release.case_decision_second_check_without_both_confirmations', now));
  };
  const outcomesFor = (row: Case, deal: DealView): Outcome[] => (row.kind === 'cancellation' || deal.status === 'CANCELLATION_REQUESTED' ? ['refund', 'not_upheld'] : ['release', 'refund']);

  // ── Taking effect ───────────────────────────────────────────
  /** Runs inside the transaction that made the decision final, so both happen or neither does. */
  const carryOutNow = async (tx: Tx, actor: Staff, row: Case, deal: DealView, decision: Decision): Promise<void> => {
    await set(tx, decision.id, { carriedOutAt: ctx.clock.now() }); // first: until then this very decision blocks the release
    if (decision.outcome === 'not_upheld') {
      await ctx.transitionDeal(tx, { dealId: deal.id, event: 'cancellation_not_upheld', actor, context: { decisionId: decision.id, reason: decision.reason } });
    } else if (decision.outcome === 'release') {
      const answer = await ctx.ports.settlement.evaluateRelease(deal.id, { kind: 'case_decision', caseId: row.id, decisionId: decision.id }, tx);
      if (answer === 'not_ready') throw fail('STATE_CHANGED', { release: 'not_possible_now' });
    } else {
      // TODO(open-question Q14): on a settled deal, the policy behind this call decides who repays and when the renter gets it.
      await ctx.ports.settlement.requestRefund({ dealId: deal.id, amount: decision.refundAmount!, source: { kind: 'case', caseId: row.id, decisionId: decision.id }, actor, reason: decision.reason }, tx);
    }
    store.count(`carried_out_${decision.outcome!}`, row.kind);
  };
  const tell = async (tx: Tx, row: Case, decision: Decision): Promise<void> => {
    const [stage, outcome] = [decision.kind as 'decision' | 'review', decision.outcome as Outcome];
    await store.say(tx, row, stage === 'review' ? 'case_review_decided' : 'case_decided', { outcome });
    await ctx.emit(tx, { type: 'case.decided', aggregate: 'case', aggregateId: row.id, dealId: row.dealId, audience: (await store.audience(row, tx)).map((x) => x.userId), payload: { case_id: row.id, deal_id: row.dealId!, stage, outcome } });
    store.count(stage === 'review' ? 'review_decided' : 'decided', row.kind);
  };
  const finalFirst = async (tx: Tx, actor: Staff, row: Case, deal: DealView, decision: Decision): Promise<Case> => {
    const now = ctx.clock.now();
    const next = await store.set(tx, row.id, { status: 'decided', decidedAt: now, reviewUntil: addDays(now, await store.config('case.review_window_days')), clockPausedAt: null });
    await store.audit(tx, actor, 'decided', row, { before: { status: row.status }, after: { status: 'decided', outcome: decision.outcome }, reason: decision.reason, evidence: { decision_id: decision.id } });
    await tell(tx, next, decision);
    const hold = await store.config('case.decision_hold_days');
    if (hold > 0 && decision.outcome !== 'not_upheld') await set(tx, decision.id, { holdUntil: addDays(now, hold) }); // G-34
    else await carryOutNow(tx, actor, next, deal, decision);
    return next;
  };
  const finalReview = async (tx: Tx, actor: Staff, row: Case, deal: DealView, review: Decision, first: Decision): Promise<Case> => {
    const now = ctx.clock.now();
    const same = review.outcome === first.outcome;
    const next = await store.set(tx, row.id, { status: 'closed', closedAt: now, closeReason: 'review_decided' });
    await store.audit(tx, actor, 'review_decided', row, { before: { status: row.status, outcome: first.outcome }, after: { status: 'closed', outcome: review.outcome }, reason: review.reason, evidence: { decision_id: review.id } });
    await tell(tx, next, review);
    if (heldStill(first)) { // the money hasn't moved yet, so the review simply has the last word
      if (same) { await set(tx, review.id, { carriedOutAt: now }); await carryOutNow(tx, actor, next, deal, first); }
      else { await set(tx, first.id, { supersededAt: now }); await carryOutNow(tx, actor, next, deal, review); }
      return next;
    }
    if (!same && review.outcome === 'refund') { await carryOutNow(tx, actor, next, deal, review); return next; }
    await set(tx, review.id, { carriedOutAt: now });
    if (!same) { // G-39: the renter already has the money back. People sort it out.
      ctx.telemetry.financeAlerts.inc({ reason: 'review_reversed_refund' });
      ctx.logger.error('finance alert', { reason: 'review_reversed_refund', deal_id: deal.id, case_id: row.id });
      await store.audit(tx, actor, 'finance_task_opened', row, { reason: 'review_reversed_refund', evidence: { decision_id: review.id } });
    }
    return next;
  };

  // ── What staff do ───────────────────────────────────────────
  const reviewFacts = (first: Decision) => ({ deciderId: first.decidedBy, deciderApproverId: first.approvedBy });
  const must = <T>(x: T | null): T => { if (x === null) throw fail('STATE_CHANGED', { decision: 'missing' }); return x; };
  const otherCase = async (tx: Tx, row: Case): Promise<void> => {
    const other = await store.undecidedOn(tx, row.dealId!);
    if (other && other.id !== row.id) throw fail('CASE_OPEN', { case_id: other.id }); // decide that one first, or two answers could pull the same money apart
  };

  const decide = async (tx: Tx, actor: Staff, id: Uuid, i: { outcome: Outcome; reason: string }): Promise<{ row: Case; decision: Decision }> => {
    const { row: found, deal } = await store.lock(tx, id);
    const reviewing = found.status === 'review_requested';
    const first = reviewing ? must(await store.standing(id, 'decision', tx)) : null;
    if (first) await store.authorizeStaff(actor, 'case.handle_review', found, { tx, facts: reviewFacts(first) });
    await store.authorizeStaff(actor, 'case.decide', found, { tx });
    const row = await clock.settle(tx, found);
    const no = blocked(actor, row, await store.decisions(id, tx));
    if (no || !deal) throw fail('STATE_CHANGED', { case: row.status, reason: no });
    if (!outcomesFor(row, deal).includes(i.outcome)) throw invalidField('outcome', 'not_possible_for_this_case');

    const upheld = first !== null && first.outcome === i.outcome && !heldStill(first);
    if (reviewing && !upheld) await otherCase(tx, row);
    const amount = await wholeAmount(tx, deal.id);
    const second = !upheld && (await needsSecond(deal, i.outcome, amount));
    const [decision] = await q(tx).insert(d).values({
      id: newId(), caseId: id, kind: reviewing ? 'review' : 'decision', outcome: i.outcome, refundAmount: i.outcome === 'refund' ? amount : null, reason: i.reason, decidedBy: actor.id, approvalStatus: second ? 'pending' : 'not_required', createdAt: ctx.clock.now(),
    }).returning();
    if (!second) { const after = first ? await finalReview(tx, actor, row, deal, decision!, first) : await finalFirst(tx, actor, row, deal, decision!); return { row: after, decision: await read(tx, decision!.id) }; }
    await store.audit(tx, actor, 'decision_proposed', row, { after: { outcome: i.outcome, amount }, reason: i.reason, evidence: { decision_id: decision!.id } });
    store.count('decision_proposed', row.kind);
    return { row, decision: decision! };
  };

  /** A second person's yes or no. Nobody but staff hears of a decision before this. */
  const check = async (tx: Tx, actor: Staff, decisionId: Uuid, i: { approve: boolean; reason?: string | undefined }): Promise<{ row: Case; decision: Decision }> => {
    const [peek] = await q(tx).select({ caseId: d.caseId }).from(d).where(eq(d.id, decisionId));
    if (!peek) throw fail('NOT_FOUND');
    const { row, deal } = await store.lock(tx, peek.caseId!);
    const decision = await read(tx, decisionId);
    const first = decision.kind === 'review' ? must(await store.standing(row.id, 'decision', tx)) : null;
    if (first) await store.authorizeStaff(actor, 'case.handle_review', row, { tx, facts: reviewFacts(first) });
    await store.authorizeStaff(actor, 'case.approve_high_value', row, { tx, facts: { makerId: decision.decidedBy } });
    if (decision.approvalStatus !== 'pending') throw fail('STATE_CHANGED', { decision: decision.approvalStatus });
    const next = await set(tx, decisionId, { approvalStatus: i.approve ? 'approved' : 'rejected', approvalReason: i.reason ?? null, ...(i.approve ? { approvedBy: actor.id } : {}) });
    await store.audit(tx, actor, i.approve ? 'decision_approved' : 'decision_rejected', row, { after: { outcome: next.outcome }, ...(i.reason ? { reason: i.reason } : {}), evidence: { decision_id: decisionId, decided_by: next.decidedBy } });
    store.count(i.approve ? 'decision_approved' : 'decision_rejected', row.kind);
    if (!i.approve) return { row, decision: next }; // back to whoever is deciding
    if (first && (next.outcome !== first.outcome || heldStill(first))) await otherCase(tx, row);
    const after = first ? await finalReview(tx, actor, row, deal!, next, first) : await finalFirst(tx, actor, row, deal!, next);
    return { row: after, decision: await read(tx, decisionId) };
  };

  /** G-34: a decision that was on hold moves its money when a person says so. The end of the hold does nothing by itself (R4). */
  const carryOut = async (tx: Tx, actor: Staff, decisionId: Uuid): Promise<{ row: Case; decision: Decision }> => {
    const [peek] = await q(tx).select({ caseId: d.caseId }).from(d).where(eq(d.id, decisionId));
    if (!peek) throw fail('NOT_FOUND');
    const { row, deal } = await store.lock(tx, peek.caseId!);
    await store.authorizeStaff(actor, 'case.decide', row, { tx });
    const decision = await read(tx, decisionId);
    if (row.status !== 'decided' || !decision.holdUntil || decision.carriedOutAt || decision.supersededAt) throw fail('STATE_CHANGED', { case: row.status });
    if (ctx.clock.now() < decision.holdUntil) throw fail('STATE_CHANGED', { on_hold_until: decision.holdUntil.toISOString() });
    await store.audit(tx, actor, 'decision_carried_out', row, { after: { outcome: decision.outcome }, evidence: { decision_id: decisionId } });
    await carryOutNow(tx, actor, row, deal!, decision);
    return { row, decision: decision };
  };

  /**
   * Ends a case that needs no decision: a security case, or one the system opened that has sorted itself out. A dispute that a
   * person raised always gets a decision. Closing releases nothing unless both people have confirmed (R3, G-03).
   */
  const close = async (tx: Tx, actor: Staff, id: Uuid, i: { reason: string; restoreSignIn: boolean }): Promise<Case> => {
    const { row, deal } = await store.lock(tx, id);
    await store.authorizeStaff(actor, 'case.work', row, { tx });
    if (!isUndecided(row)) throw fail('STATE_CHANGED', { case: row.status });
    if (i.restoreSignIn && row.kind !== 'security') throw invalidField('restore_sign_in', 'only_for_security_cases');
    const both = deal !== null && deal.renterConfirmedAt !== null && deal.landlordConfirmedAt !== null;
    if (deal) {
      const needsDecision = row.raisedRole !== null || deal.status === 'DISPUTED' || deal.status === 'CANCELLATION_REQUESTED' || (row.kind === 'move_in_unconfirmed' && !both) || (await store.standing(id, 'decision', tx)) !== null;
      if (needsDecision) throw fail('STATE_CHANGED', { case: row.status, reason: 'needs_a_decision' });
    }
    const next = await store.set(tx, id, { status: 'closed', closedAt: ctx.clock.now(), closeReason: i.reason });
    if (i.restoreSignIn) {
      const others = await store.openSecurityOn(tx, row.subjectUserId!);
      if (others > 0) throw fail('CASE_OPEN', { other_security_cases: others });
      if (!(await ctx.ports.identity.restoreSignIn(row.subjectUserId!, i.reason, actor, tx))) throw fail('STATE_CHANGED', { sign_in: 'not_locked' });
    }
    await store.audit(tx, actor, 'closed', row, { before: { status: row.status }, after: { status: 'closed', sign_in_restored: i.restoreSignIn }, reason: i.reason });
    await store.say(tx, next, 'case_closed');
    store.count('closed', row.kind);
    if (deal?.status === 'AWAITING_MOVE_IN_CONFIRMATION' && both) await ctx.ports.settlement.evaluateRelease(deal.id, { kind: 'case_closed', caseId: id }, tx);
    return next;
  };

  /** What the deal's own rules read. A decision that isn't about money, or that a review overtook, gives them nothing to act on. */
  const view = async (id: Uuid, tx?: Tx): Promise<CaseDecisionView | null> => {
    const [x] = await ctx.db.on(tx).select().from(d).where(eq(d.id, id));
    if (!x || x.supersededAt || x.outcome === 'not_upheld') return null;
    const { dealId } = await store.get(x.caseId!, tx);
    return { id: x.id, caseId: x.caseId!, dealId, outcome: x.outcome as 'release' | 'refund', refundAmount: x.refundAmount, approvalStatus: x.approvalStatus as 'pending', decidedBy: x.decidedBy, approvedBy: x.approvedBy };
  };
  return { decide, check, carryOut, close, view, blocked, outcomesFor };
};
export type Decisions = ReturnType<typeof createDecisions>;

import { eq } from 'drizzle-orm';
import type { Actor, DealView, SettlementPort, TermsView, Tx } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { ZERO, sum } from '../../platform/money/index.js';
import { ACCOUNTS, type Ledger, type Line } from './ledger.js';
import { magnitude, type Store } from './store.js';

const { releases, transfers } = schema;
type Trigger = Parameters<SettlementPort['evaluateRelease']>[1];

/** The only way held money is released (R3). No job may import this file; test/payments/static.test.ts checks. */
export const createRelease = (ctx: AppContext, s: { store: Store; ledger: Ledger }) => {
  const { store, ledger } = s;

  /** Who decided. A joint confirmation is signed by whoever confirmed last. */
  const decider = async (deal: DealView, trigger: Trigger, tx: Tx): Promise<Actor | null> => {
    if (trigger.kind === 'case_decision') {
      const d = await ctx.ports.cases.getDecision(trigger.decisionId, tx);
      return d ? { type: 'staff', id: d.approvedBy ?? d.decidedBy, roles: [d.approvedBy ? 'case_lead' : 'case_reviewer'], sessionId: d.id } : null;
    }
    if (!deal.renterConfirmedAt || !deal.landlordConfirmedAt) return null;
    return deal.renterConfirmedAt > deal.landlordConfirmedAt ? { type: 'user', id: deal.renterId, role: 'renter', sessionId: deal.id } : { type: 'user', id: deal.landlordId, role: 'landlord', sessionId: deal.id };
  };

  /** J3. Kribb's fees are posted gross; what part of them is VAT is kept as a note until Q22 is answered. */
  const kribbLines = (terms: TermsView, dealId: string): Line[] => terms.lines.filter((l) => l.recipient === 'kribb').map((l) => {
    const amount = magnitude(l.amount);
    if (l.code !== 'renter_service_fee' && l.code !== 'landlord_fee') return { account: l.code === 'fee_vat' ? 'vat:fees' : `revenue:${l.code}`, credit: amount, dealId };
    const v = ctx.openPolicies.feeVat.breakdown(amount, l.code, ctx.clock.now());
    return { account: `revenue:${l.code}`, credit: amount, dealId, memo: JSON.stringify({ net: v.net, vat: v.vat, vat_bps: v.vatBps, treatment: v.treatment }) };
  });

  const evaluateRelease: SettlementPort['evaluateRelease'] = async (dealId, trigger, tx) => {
    const deal = await store.lockDeal(tx, dealId); // a new case takes this lock too, so only one of them can win
    const [done] = await q(tx).select({ id: releases.id }).from(releases).where(eq(releases.dealId, dealId));
    if (done) return 'already_released';
    const actor = await decider(deal, trigger, tx);
    if (!actor) return 'not_ready';
    try {
      // canRelease() runs here, as the guard of T18, T21 and T32.
      await ctx.transitionDeal(tx, trigger.kind === 'case_decision'
        ? { dealId, event: 'case_decided_release', actor, context: { decisionId: trigger.decisionId } } : { dealId, event: 'second_confirmation', actor });
    } catch (e) {
      if (e instanceof AppError && (e.code === 'CASE_OPEN' || e.code === 'STATE_CHANGED')) return 'not_ready';
      throw e;
    }

    const terms = (await ctx.ports.terms.agreed(dealId, tx))!;
    const held = await ledger.balance(ACCOUNTS.held(dealId), tx);
    if (held !== terms.renterTotal || sum([terms.landlordNet, terms.agentNet, terms.kribbTotal]) !== held) {
      store.alert('held_amount_differs', { dealId });
      throw new Error('the held money differs from the agreed terms'); // R1: stop, and undo the transition
    }
    if (terms.agentNet > ZERO && !deal.agentId) throw new Error('the terms pay an agent this deal does not have');
    const releaseId = newId();
    const now = ctx.clock.now();
    const approvedBy = trigger.kind === 'case_decision' ? 'case_decision' : 'joint_confirmation';
    await q(tx).insert(releases).values({ id: releaseId, dealId, approvedAt: now, approvedBy, caseId: trigger.kind === 'case_decision' ? trigger.caseId : null });
    await ledger.post(tx, {
      key: `release:${dealId}`, kind: 'release', entries: [
        { account: ACCOUNTS.held(dealId), debit: held, dealId },
        { account: ACCOUNTS.payable('landlord', deal.landlordId), credit: terms.landlordNet, dealId },
        ...(terms.agentNet > ZERO ? [{ account: ACCOUNTS.payable('agent', deal.agentId!), credit: terms.agentNet, dealId }] : []),
        ...kribbLines(terms, dealId),
      ],
    });
    const recipients = [{ role: 'landlord', id: deal.landlordId, amount: terms.landlordNet }, { role: 'agent', id: deal.agentId, amount: terms.agentNet }, { role: 'kribb', id: null, amount: terms.kribbTotal }].filter((x) => x.amount > ZERO);
    await q(tx).insert(transfers).values(recipients.map((x) => ({ id: newId(), releaseId, recipientRole: x.role, recipientId: x.id, amount: x.amount, status: 'pending', idempotencyKey: `${dealId}:release:${x.role}`, createdAt: now })));
    await ctx.audit(tx, { actor, action: 'release.approved', entity: { type: 'release', id: releaseId }, after: { approved_by: approvedBy, amount: held, transfers: recipients.length }, evidence: { deal_id: dealId, ...(trigger.kind === 'confirmation' ? {} : { case_id: trigger.caseId }) } });
    await store.say(tx, dealId, 'release_approved');
    await ctx.emit(tx, { type: 'release.approved', aggregate: 'release', aggregateId: releaseId, dealId, audience: await store.audience(dealId, tx), payload: { deal_id: dealId, release_id: releaseId, approved_by: approvedBy } });
    await store.next(tx, 'transfers', dealId, dealId);
    ctx.telemetry.settlements.inc({ event: 'released' });
    return 'released';
  };
  return { evaluateRelease };
};
export type Release = ReturnType<typeof createRelease>;

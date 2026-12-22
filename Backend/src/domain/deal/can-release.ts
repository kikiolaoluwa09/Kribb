import type { CaseDecisionView, Kobo, Uuid } from '../../contracts/index.js';
import type { ErrorCode } from '../../platform/errors/index.js';

export interface ReleaseFacts {
  dealId: Uuid;
  renterConfirmedAt: Date | null; landlordConfirmedAt: Date | null;
  /** CasePort.blocksRelease (G-02). */
  caseBlocks: boolean;
  /** null for the joint-confirmation route. */
  decision: CaseDecisionView | null;
  held: Kobo; makerCheckerAbove: Kobo;
  /** G-01. */
  secondCheckWithoutBothConfirmations: boolean;
}
export type ReleaseAnswer = { ok: true; via: 'joint_confirmation' | 'case_decision' } | { ok: false; code: ErrorCode; details: Record<string, unknown> };

/** True when a second person's approval is recorded, or the decision didn't need one. */
export const decisionStands = (decision: CaseDecisionView, needsSecond: boolean): boolean =>
  decision.approvalStatus === 'approved' ? decision.approvedBy !== null && decision.approvedBy !== decision.decidedBy
    : decision.approvalStatus === 'not_required' && !needsSecond;

/**
 * The only two ways held money may be released (R3, G-01): both people confirmed, or a written staff decision.
 * There is deliberately no input for a deadline or a job.
 */
export const canRelease = (f: ReleaseFacts): ReleaseAnswer => {
  const both = f.renterConfirmedAt !== null && f.landlordConfirmedAt !== null;
  if (f.caseBlocks) return { ok: false, code: 'CASE_OPEN', details: {} };
  if (!f.decision) {
    return both ? { ok: true, via: 'joint_confirmation' }
      : { ok: false, code: 'STATE_CHANGED', details: { waiting_for: [...(f.renterConfirmedAt ? [] : ['renter']), ...(f.landlordConfirmedAt ? [] : ['landlord'])] } };
  }
  if (f.decision.dealId !== f.dealId || f.decision.outcome !== 'release') return { ok: false, code: 'CASE_OPEN', details: { decision: 'not_a_release' } };
  const needsSecond = f.held > f.makerCheckerAbove || (!both && f.secondCheckWithoutBothConfirmations);
  return decisionStands(f.decision, needsSecond) ? { ok: true, via: 'case_decision' } : { ok: false, code: 'CASE_OPEN', details: { decision: 'needs_second_approval' } };
};

import type { DealStatus, Uuid } from '../contracts/index.js';

/** R10. Ask on every request and for every channel; never cache the answer. */
const PAID: ReadonlySet<DealStatus> = new Set<DealStatus>([
  'FUNDED', 'CANCELLATION_REQUESTED', 'DISPUTED', 'AWAITING_MOVE_IN_CONFIRMATION', 'RELEASE_APPROVED', 'SETTLEMENT_PROCESSING',
  'PAYOUT_FAILED', 'SETTLEMENT_EXCEPTION', 'SETTLED',
]);

/** Other people's numbers, once payment is confirmed. Closed again after a refund, when the parties have no deal. */
export const mayShowPhone = (viewer: { isLiveParty: boolean }, dealStatus: DealStatus): boolean => viewer.isLiveParty && PAID.has(dealStatus);

/** The exact address and pin. */
export const mayShowAddress = (f: { viewerId: Uuid; ownerId: Uuid; mandatedAgentId: Uuid | null; hasConfirmedInspection: boolean }): boolean =>
  f.viewerId === f.ownerId || (f.mandatedAgentId !== null && f.viewerId === f.mandatedAgentId) || f.hasConfirmedInspection;

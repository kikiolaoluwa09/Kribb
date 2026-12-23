import type { MandatePort } from '../../contracts/index.js';
import { mandateView } from './room.js';
import type { Services } from './services.js';

export const mandatePort = ({ room, mandates }: Services): MandatePort => ({
  async active(listingId, tx) { const row = await room.activeMandate(listingId, tx); return row && mandateView(row); },
  async forDeal(dealId, tx) {
    const deal = await room.find(dealId, tx);
    const row = deal && (await room.dealMandate(deal, tx));
    return row ? mandateView(row) : null;
  },
  activeListingIds: mandates.activeListingIds,
});

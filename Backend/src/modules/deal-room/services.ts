import type { AppContext } from '../../context.js';
import { createBids } from './bids.js';
import { createDeals } from './deals.js';
import { createMandates } from './mandates.js';
import { createRoom } from './room.js';
import { createStatus } from './status.js';

export const createServices = (ctx: AppContext) => {
  const room = createRoom(ctx);
  const status = createStatus(ctx);
  const mandates = createMandates(ctx, room);
  const deals = createDeals(ctx, room, mandates);
  const bids = createBids(ctx, room);
  return { ctx, room, status, mandates, deals, bids };
};
export type Services = ReturnType<typeof createServices>;

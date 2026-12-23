import type { AppContext } from '../../context.js';
import { createBids } from './bids.js';
import { createDeals } from './deals.js';
import { createInspections } from './inspections.js';
import { createMandates } from './mandates.js';
import { createRoom } from './room.js';
import { createStatus } from './status.js';

export const createServices = (ctx: AppContext) => {
  const room = createRoom(ctx);
  const status = createStatus(ctx);
  const mandates = createMandates(ctx, room);
  const inspections = createInspections(ctx, room, status);
  const deals = createDeals(ctx, room, mandates, inspections);
  const bids = createBids(ctx, room);
  return { ctx, room, status, mandates, deals, bids, inspections };
};
export type Services = ReturnType<typeof createServices>;

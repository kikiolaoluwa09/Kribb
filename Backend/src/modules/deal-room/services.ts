import type { AppContext } from '../../context.js';
import { createMandates } from './mandates.js';
import { createRoom } from './room.js';

export const createServices = (ctx: AppContext) => {
  const room = createRoom(ctx);
  const mandates = createMandates(ctx, room);
  return { ctx, room, mandates };
};
export type Services = ReturnType<typeof createServices>;

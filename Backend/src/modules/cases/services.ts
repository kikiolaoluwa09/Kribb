import type { CaseKind, CasePort } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { createCaseClock } from './case-clock.js';
import { createDeadlines } from './deadlines.js';
import { createDecisions } from './decisions.js';
import { createDesk } from './desk.js';
import { createIntake } from './intake.js';
import { createReplies } from './replies.js';
import { createStore } from './store.js';

export const createServices = (ctx: AppContext) => {
  const store = createStore(ctx);
  const base = { store, clock: createCaseClock(ctx, { store }) };
  const intake = createIntake(ctx, base);
  const decisions = createDecisions(ctx, base);
  /** G-02: undecided, or decided but still waiting to be approved or carried out. */
  const blockingKinds: CasePort['blockingKinds'] = async (dealId, tx) => {
    const undecided = await store.undecidedOn(tx, dealId);
    return [...new Set([...(undecided ? [undecided.kind] : []), ...(await store.unfinished(tx, dealId)).map((x) => x.kind)])] as CaseKind[];
  };
  const port: CasePort = { blocksRelease: async (dealId, tx) => (await blockingKinds(dealId, tx)).length > 0, blockingKinds, open: intake.open, autoCloseMoveInCase: intake.autoClose, getDecision: decisions.view };
  return { ctx, ...base, intake, decisions, desk: createDesk(ctx, base), replies: createReplies(ctx, base), deadlines: createDeadlines(ctx, base), port };
};
export type Services = ReturnType<typeof createServices>;

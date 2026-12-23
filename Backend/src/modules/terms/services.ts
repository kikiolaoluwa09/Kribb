import type { AppContext } from '../../context.js';
import { createAgreements } from './agreement.js';
import { createTerms } from './service.js';
import { createStore } from './store.js';

export const createServices = (ctx: AppContext) => {
  const store = createStore(ctx);
  return { ctx, terms: createTerms(ctx, store), agreements: createAgreements(ctx, store) };
};
export type Services = ReturnType<typeof createServices>;

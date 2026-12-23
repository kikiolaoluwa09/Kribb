import type { PaymentsPort, SettlementPort } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { FAKE_REVENUE_ACCOUNT } from '../../adapters/payment-partner/fake.js';
import { createCancellations } from './cancellations.js';
import { createCollections } from './collections.js';
import { createJobs } from './jobs.js';
import { ACCOUNTS, createLedger } from './ledger.js';
import { createMoneyViews } from './money-views.js';
import { createMoveInDue } from './move-in-due.js';
import { createMoveIn } from './move-in.js';
import { createPartnerEvents } from './partner-events.js';
import { createPayoutAccounts } from './payout-accounts.js';
import { createPayouts } from './payouts.js';
import { createReceipts } from './receipts.js';
import { createReconciliation } from './reconciliation.js';
import { createRecoveries } from './recoveries.js';
import { createRefunds } from './refunds.js';
import { createRelease } from './release.js';
import { createStore } from './store.js';
import { createTransfers } from './transfers.js';

export const createServices = (ctx: AppContext) => {
  const kribbAccount = ctx.env.KRIBB_REVENUE_ACCOUNT_ID ?? FAKE_REVENUE_ACCOUNT; // loadEnv() insists on a real one outside the fake
  const base = { store: createStore(ctx), ledger: createLedger(ctx), receipts: createReceipts(ctx), kribbAccount };
  const accounts = createPayoutAccounts(ctx);
  const recoveries = createRecoveries(ctx, base);
  const refunds = createRefunds(ctx, { ...base, recoveries });
  const collections = createCollections(ctx, { ...base, refunds });
  const payouts = createPayouts(ctx, { ...base, accounts });
  const transfers = createTransfers(ctx, { ...base, accounts, payouts });
  const release = createRelease(ctx, base);
  const due = createMoveInDue(ctx, base);
  const moveIn = createMoveIn(ctx, { ...base, due, release });
  const cancellations = createCancellations(ctx, { ...base, refunds });
  const reconciliation = createReconciliation(ctx, base);
  const partnerEvents = createPartnerEvents(ctx, { collections, payouts, refunds });
  const views = createMoneyViews(ctx, base);
  const jobs = createJobs(ctx, { ...base, collections, due, accounts, reconciliation, cancellations, transfers, payouts, refunds, recoveries });
  const payments: PaymentsPort = {
    startCollection: collections.startCollection, heldForDeal: (dealId, tx) => base.ledger.balance(ACCOUNTS.held(dealId), tx),
    async heldForDeals(ids) {
      const found = await base.ledger.balances(ids.map((id) => ACCOUNTS.held(id)));
      return new Map(ids.flatMap((id) => { const held = found.get(ACCOUNTS.held(id)); return held ? [[id, held] as const] : []; }));
    },
    replayEvent: partnerEvents.replay, replayEvents: partnerEvents.replaySince, dailyTotals: views.dailyTotals,
  };
  const settlement: SettlementPort = { evaluateRelease: release.evaluateRelease, requestRefund: refunds.requestRefund };
  return { ctx, ...base, accounts, recoveries, refunds, collections, payouts, transfers, release, due, moveIn, cancellations, reconciliation, partnerEvents, views, jobs, ports: { payments, settlement } };
};
export type Services = ReturnType<typeof createServices>;

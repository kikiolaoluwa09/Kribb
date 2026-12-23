import { eq } from 'drizzle-orm';
import type { ApprovalView, BidView, CaseDecisionView, CaseKind, Kobo, DealStatus, ListingForDeal, MandateView, Ports, Uuid } from '../../src/contracts/index.js';
import type { AppContext } from '../../src/context.js';
import { q, schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { ZERO, kobo } from '../../src/platform/money/index.js';

/** Facts the deal guards ask other modules for. Tests set these directly; anything unset is the safe answer. */
export class World {
  listing: ListingForDeal | null = null;
  listingVisible = true;
  activeListings: Uuid[] = [];
  mandate: MandateView | null = null;
  /** What mandates.forDeal answers, when it differs from the active one. */
  dealMandate: MandateView | null = null;
  inspection: 'none' | 'confirmed' | 'completed' = 'none';
  bids = new Map<Uuid, BidView>();
  payoutAccountActive = false;
  openDeals: { id: Uuid; listingId: Uuid; renterId: Uuid; status: DealStatus }[] = [];
  freezes: { userId: Uuid; until: Date }[] = [];
  agreedTerms: { version: number; renterTotal: Kobo } | null = null;
  termsBuilt: Uuid[] = [];
  termsFail = false;
  held: Kobo = ZERO;
  caseBlocks = false;
  decisions = new Map<Uuid, CaseDecisionView>();
  approvals = new Map<Uuid, ApprovalView>();
  /** Open cases by deal, until 06. `touched`: someone has written in it, so it can't close by itself (G-03). */
  cases = new Map<Uuid, { id: Uuid; kind: CaseKind; touched: boolean }>();
  caseFails = false;

  readonly ports: Pick<Ports, 'listings' | 'mandates' | 'inspections' | 'deals' | 'payoutAccounts' | 'terms' | 'payments' | 'cases' | 'approvals'> = {
    listings: partial<Ports['listings']>({
      getForDeal: async () => this.listing, isVisibleTo: async () => this.listingVisible,
      lock: async () => { if (!this.listing) throw new Error('no listing'); return this.listing; },
    }),
    mandates: { active: async () => this.mandate, forDeal: async () => this.dealMandate ?? this.mandate, activeListingIds: async () => this.activeListings },
    inspections: {
      hasConfirmed: async () => this.inspection !== 'none', hasConfirmedOnDeal: async () => this.inspection !== 'none', hasCompletedOnDeal: async () => this.inspection === 'completed', forViewer: async () => null,
    },
    deals: partial<Ports['deals']>({
      openOnListing: async (id) => this.openDeals.filter((d) => d.listingId === id), openDealIds: async (user) => this.openDeals.filter((d) => d.renterId === user).map((d) => d.id),
      get: async (id) => { const d = this.openDeals.find((x) => x.id === id); return d ? { ...d, reference: 'TEST', landlordId: d.renterId, agentId: null, currentTermsVersion: null, agreedTermsVersion: null, payBy: null, moveInOn: null, renterConfirmedAt: null, landlordConfirmedAt: null, heldForReportAt: null, version: 1 } : null; },
      getBid: async (id) => this.bids.get(id) ?? null }),
    payoutAccounts: partial<Ports['payoutAccounts']>({ hasActive: async () => this.payoutAccountActive, freezeChanges: async (userId, until) => { this.freezes.push({ userId, until }); } }),
    terms: partial<Ports['terms']>({
      get: async () => null, proposal: async () => null,
      agreed: async (dealId) => this.agreedTerms && { dealId, ...this.agreedTerms, status: 'agreed', lines: [], landlordNet: kobo(0), agentNet: kobo(0), kribbTotal: kobo(0), configSnapshot: {}, agreementDocKey: null },
      // Until 04. Counts the calls, and can fail like the real one.
      buildForDeal: async (dealId) => { if (this.termsFail) throw new Error('terms could not be built'); this.termsBuilt.push(dealId); return { dealId, version: 1, status: 'pending_landlord', lines: [], renterTotal: kobo(0), landlordNet: kobo(0), agentNet: kobo(0), kribbTotal: kobo(0), configSnapshot: {}, agreementDocKey: null }; },
    }),
    payments: partial<Ports['payments']>({ heldForDeal: async () => this.held }),
    cases: partial<Ports['cases']>({
      blocksRelease: async (dealId) => this.caseBlocks || this.cases.has(dealId), blockingKinds: async (dealId) => { const c = this.cases.get(dealId); return c ? [c.kind] : []; },
      open: async (i, tx) => {
        if (this.caseFails) throw new Error('cases are down');
        const id = newId();
        await q(tx).insert(schema.cases).values({ id, reference: id, kind: i.kind, status: 'awaiting_reply', dealId: i.dealId ?? null, subjectUserId: i.subjectUserId ?? null });
        if (i.dealId) this.cases.set(i.dealId, { id, kind: i.kind, touched: false });
        return id;
      },
      autoCloseMoveInCase: async (dealId, tx) => {
        const c = this.cases.get(dealId);
        if (c?.kind !== 'move_in_unconfirmed' || c.touched) return false;
        await q(tx).update(schema.cases).set({ status: 'closed' }).where(eq(schema.cases.id, c.id));
        return this.cases.delete(dealId);
      },
      getDecision: async (id) => this.decisions.get(id) ?? null }),
    approvals: { get: async (id) => this.approvals.get(id) ?? null },
  };
  /** `skip` names the ports a real module under test has already bound. */
  bind(ctx: Pick<AppContext, 'bindPort'>, skip: readonly string[] = []) { for (const [name, port] of Object.entries(this.ports)) if (!skip.includes(name)) ctx.bindPort(name as keyof Ports, port as never); return this; }
}
const partial = <T extends object>(some: Partial<T>): T => new Proxy(some as T, {
  get: (t, k) => Reflect.get(t, k) ?? (() => { throw new Error(`the test world has no ${String(k)}`); }),
});

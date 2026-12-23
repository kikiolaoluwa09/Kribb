// src/contracts/index.ts — the only thing modules import from each other.
export type Uuid = string;
export type Kobo = number & { readonly __kobo: unique symbol };   // safe integer, never fractional
export type Bps  = number & { readonly __bps: unique symbol };    // 10% = 1000
export type Role = 'renter' | 'landlord' | 'agent';
export type StaffRole = 'case_reviewer' | 'case_lead' | 'listing_reviewer' | 'finance_ops' | 'support' | 'admin';
export type Tx = { readonly __tx: unique symbol };                // the open Drizzle transaction
export type Actor =
  | { type: 'user'; id: Uuid; role: Role; sessionId: Uuid }
  | { type: 'staff'; id: Uuid; roles: StaffRole[]; sessionId: Uuid }
  | { type: 'system'; job: string }
  | { type: 'partner'; eventId: Uuid };

// ── 01 identity ──────────────────────────────────────────────
export interface UserSummary { id: Uuid; firstName: string; lastName: string; roles: Role[]; status: string; showFirstName: boolean }
export interface IdentityPort {
  getUser(id: Uuid, tx?: Tx): Promise<UserSummary | null>;
  findByPhone(e164: string): Promise<UserSummary | null>;
  /** Decrypts. The caller must have passed authorize() for this viewer first. */
  revealPhone(id: Uuid, purpose: 'deal_party' | 'voice_proxy' | 'sms' | 'staff_reveal'): Promise<string>;
  maskedPhone(id: Uuid): Promise<string>;                          // 0803 ••• 4567
  contactChannels(id: Uuid): Promise<{ email: string | null; pushTokens: { deviceId: Uuid; token: string }[] }>;
  verifiedLegalName(id: Uuid): Promise<string | null>;             // from the approved identity check
  lockSignIn(id: Uuid, reason: string, tx?: Tx): Promise<void>;
  revokeAllSessions(id: Uuid, reason: string, tx?: Tx): Promise<void>;
  anonymise(id: Uuid, tx: Tx): Promise<void>;                      // used by 11 only
}
export type CheckKind = 'phone' | 'identity' | 'lasrera' | 'ownership' | 'utility_bill' | 'landlord_id' | 'payout_name';
export interface CheckView { id: Uuid; kind: CheckKind; status: 'pending' | 'approved' | 'failed' | 'expired'; checkedAt: Date | null; expiresAt: Date | null }
export interface VerificationPort {
  listChecks(subject: { type: 'user' | 'listing'; id: Uuid }): Promise<CheckView[]>;
  isApproved(subject: { type: 'user' | 'listing'; id: Uuid }, kind: CheckKind, at: Date): Promise<boolean>;
  isVerifiedAgent(userId: Uuid, at: Date): Promise<boolean>;       // computed, never stored (R21)
  submitDocument(i: { subject: { type: 'user' | 'listing'; id: Uuid }; kind: CheckKind; documentKey: string; details?: Record<string, unknown> }, tx: Tx): Promise<Uuid>;
}

// ── 02 listings ──────────────────────────────────────────────
export interface ListingForDeal {
  id: Uuid; ownerId: Uuid; status: string; showingMode: 'agent' | 'direct'; annualRent: Kobo; cautionDeposit: Kobo;
  openToOffers: boolean; earlyAccessUntil: Date | null; currentVersion: number; title: string; areaName: string;
}
export interface ListingPort {
  getForDeal(id: Uuid, tx?: Tx): Promise<ListingForDeal | null>;
  lock(id: Uuid, tx: Tx): Promise<ListingForDeal>;                 // SELECT … FOR UPDATE
  /** Owner-only value. Returns null for anyone but the owning landlord. */
  privateMinimumFor(viewer: Actor, id: Uuid): Promise<Kobo | null>;
  exactLocation(id: Uuid): Promise<{ addressLine: string; lat: number; lng: number }>;  // caller must be authorised
  isVisibleTo(viewer: Actor, id: Uuid, at: Date): Promise<boolean>;      // live + early-access rule
  hold(id: Uuid, dealId: Uuid, until: Date, tx: Tx): Promise<void>;      // live → on_hold
  releaseHold(id: Uuid, dealId: Uuid, tx: Tx): Promise<void>;            // on_hold | unavailable → live
  markUnavailable(id: Uuid, dealId: Uuid, tx: Tx): Promise<void>;        // on_hold → unavailable
  markLet(id: Uuid, dealId: Uuid, tx: Tx): Promise<void>;                // unavailable → let
  goLiveIfApproved(id: Uuid, tx: Tx): Promise<boolean>;                  // G-13
  liveCount(ownerOrAgentId: Uuid, role: 'landlord' | 'agent', tx?: Tx): Promise<number>;
  pauseOverLimit(ownerOrAgentId: Uuid, role: 'landlord' | 'agent', limit: number, tx: Tx): Promise<Uuid[]>; // newest first, never in a deal
  resumePlanPaused(ownerOrAgentId: Uuid, role: 'landlord' | 'agent', limit: number, tx: Tx): Promise<Uuid[]>;
  touchRefreshed(ids: Uuid[], at: Date, tx: Tx): Promise<void>;
  publishedVersion(id: Uuid, at: Date): Promise<{ version: number; snapshot: unknown } | null>;
  matchForCriteria(ownerOrAgentId: Uuid, criteria: unknown): Promise<{ listingId: Uuid; score: number }[]>;
}
export interface SponsoredPort { activeBoosts(listingIds: Uuid[], at: Date): Promise<Set<Uuid>> }   // provided by 07

// ── 03 deals, mandates, inspections ──────────────────────────
export interface MandateView { id: Uuid; listingId: Uuid; agentId: Uuid; landlordId: Uuid; commissionBps: Bps; commissionPayer: 'renter' | 'landlord'; editScope: ('photos' | 'description' | 'features')[]; startsOn: string; endsOn: string }
export interface MandatePort {
  active(listingId: Uuid, tx?: Tx): Promise<MandateView | null>;
  /** The mandate that earns commission on this deal: active now, or ended after its agent hosted an inspection (FR-8.7, E7). */
  forDeal(dealId: Uuid, tx?: Tx): Promise<MandateView | null>;
  activeListingIds(agentId: Uuid): Promise<Uuid[]>;
}
export interface InspectionPort {
  hasConfirmed(renterId: Uuid, listingId: Uuid, tx?: Tx): Promise<boolean>;   // confirmed | completed | no_show
  hasConfirmedOnDeal(dealId: Uuid, tx?: Tx): Promise<boolean>;
}
export interface DealView {
  id: Uuid; reference: string; status: DealStatus; listingId: Uuid; renterId: Uuid; landlordId: Uuid; agentId: Uuid | null;
  currentTermsVersion: number | null; agreedTermsVersion: number | null; payBy: Date | null; moveInOn: string | null;
  renterConfirmedAt: Date | null; landlordConfirmedAt: Date | null; heldForReportAt: Date | null; version: number;
}
export interface DealPort {
  get(id: Uuid, tx?: Tx): Promise<DealView | null>;
  lock(id: Uuid, tx: Tx): Promise<DealView>;
  isParty(dealId: Uuid, userId: Uuid): Promise<Role | null>;
  acceptedBid(dealId: Uuid, tx?: Tx): Promise<{ annualRent: Kobo; moveInOn: string } | null>;
  /** Writes deal fields that are not `status`. `status` changes only through transitionDeal(). */
  patch(dealId: Uuid, fields: Partial<Pick<DealView, 'currentTermsVersion' | 'agreedTermsVersion' | 'payBy' | 'moveInOn' | 'renterConfirmedAt' | 'landlordConfirmedAt'>>, tx: Tx): Promise<void>;
  openFromLead(i: { agent: Actor; renterId: Uuid; listingId: Uuid; message: string }, tx: Tx): Promise<Uuid>;
  systemMessage(dealId: Uuid, kind: 'system' | 'bid' | 'inspection' | 'payment' | 'case', payload: unknown, tx: Tx): Promise<void>;
  openDealIds(userId: Uuid): Promise<Uuid[]>;
}

// ── 04 terms and fees ────────────────────────────────────────
export type LineCode = 'annual_rent' | 'agent_commission' | 'renter_service_fee' | 'caution_deposit' | 'landlord_fee' | 'fee_vat';   // fee_vat: added by 04, unused unless Q22 puts VAT on top
export type Party = 'renter' | 'landlord' | 'agent' | 'kribb';
export interface TermsLine { code: LineCode; label: string; amount: Kobo; basis: { kind: 'fixed' } | { kind: 'bps'; bps: Bps; of: 'annual_rent' }; payer: Party; recipient: Party; refundable: boolean }
export interface TermsView { dealId: Uuid; version: number; status: string; lines: TermsLine[]; renterTotal: Kobo; landlordNet: Kobo; agentNet: Kobo; kribbTotal: Kobo; configSnapshot: unknown; agreementDocKey: string | null }
export interface TermsPort {
  get(dealId: Uuid, version: number, tx?: Tx): Promise<TermsView | null>;
  agreed(dealId: Uuid, tx?: Tx): Promise<TermsView | null>;        // the only version payments and releases may read
  buildForDeal(dealId: Uuid, by: 'system' | 'landlord' | 'renter', tx: Tx): Promise<TermsView>;
}

// ── 05 payments and settlement ───────────────────────────────
export interface PaymentsPort {
  startCollection(i: { purpose: 'deal' | 'pass' | 'boost_pack' | 'seat'; sourceId: Uuid; payerId: Uuid; amount: Kobo; method: 'bank_transfer' | 'card'; expiresAt: Date; idempotencyKey: string }): Promise<{ paymentId: Uuid; status: string; virtualAccount?: unknown; checkoutUrl?: string }>;
  heldForDeal(dealId: Uuid, tx?: Tx): Promise<Kobo>;               // balance of held:deal:<id>
  replayEvent(partnerEventId: Uuid, by: Actor, reason: string): Promise<void>;
  dailyTotals(from: string, to: string): Promise<{ day: string; held: Kobo; released: Kobo; refunded: Kobo }[]>;
}
export interface SettlementPort {
  /** Checks R3 under the deal lock and releases once. Safe to call any number of times. */
  evaluateRelease(dealId: Uuid, trigger: { kind: 'confirmation' } | { kind: 'case_closed'; caseId: Uuid } | { kind: 'case_decision'; caseId: Uuid; decisionId: Uuid }, tx: Tx): Promise<'released' | 'already_released' | 'not_ready'>;
  requestRefund(i: { dealId: Uuid; amount: Kobo; source: { kind: 'case'; caseId: Uuid; decisionId: Uuid } | { kind: 'cancellation'; cancellationId: Uuid }; actor: Actor; reason: string }, tx: Tx): Promise<Uuid>;
}
export interface PayoutAccountPort {
  hasActive(userId: Uuid, tx?: Tx): Promise<boolean>;
  freezeChanges(userId: Uuid, until: Date, reason: string, tx?: Tx): Promise<void>;
}

// ── 06 cases ─────────────────────────────────────────────────
export type CaseKind = 'listing_mismatch' | 'landlord_backed_out' | 'move_in_unconfirmed' | 'cancellation' | 'payment' | 'security' | 'other';
export interface CasePort {
  blocksRelease(dealId: Uuid, tx: Tx): Promise<boolean>;           // G-02
  open(i: { kind: CaseKind; dealId?: Uuid; subjectUserId?: Uuid; raisedBy: Actor; note?: string }, tx: Tx): Promise<Uuid>;
  autoCloseMoveInCase(dealId: Uuid, tx: Tx): Promise<boolean>;     // G-03
}

// ── 07 plans ─────────────────────────────────────────────────
export type Feature = 'early_access' | 'compare_agents' | 'agent_reports' | 'leads_matching' | 'lead_scores' | 'contacts' | 'demand_reports' | 'boosts' | 'auto_refresh' | 'team_sharing' | 'fast_listing_review' | 'fast_disputes';
export interface EntitlementPort {
  planFor(userId: Uuid, family: 'renter' | 'landlord' | 'agent', at: Date, tx?: Tx): Promise<{ plan: string; endsAt: Date | null; limits: { live_listings: number | null; boosts_per_30d: number; refresh_slots: number; seats: number } }>;
  directFeeBps(landlordId: Uuid, at: Date, tx?: Tx): Promise<Bps>;
  can(userId: Uuid, feature: Feature, at: Date): Promise<{ allowed: true } | { allowed: false; cheapestPlan: string }>;
}

// ── 09 reviews ───────────────────────────────────────────────
export interface ReviewPort { summary(subjectId: Uuid): Promise<{ average: number | null; count: number; breakdown: Record<1 | 2 | 3 | 4 | 5, number> }> }

// ── 10 communications ────────────────────────────────────────
export interface CommsPort { sendTransactionalEmail(i: { userId: Uuid; template: string; data: Record<string, unknown>; idempotencyKey: string }): Promise<void> }

// ── 11 privacy ───────────────────────────────────────────────
/** Every module that stores personal data implements one of these. */
export interface PrivacyContributor { name: string; exportFor(userId: Uuid): Promise<{ file: string; rows: unknown[] }[]>; eraseFor(userId: Uuid, tx: Tx): Promise<void>; purgeExpired(now: Date): Promise<number> }

// ── open product questions: the only places these are decided ─
export interface OpenPolicy { questionRef: 'Q1a' | 'Q14' | 'Q22'; confirmed: boolean }
export interface CustodyPolicy extends OpenPolicy {
  liveCollectionAllowed(): Promise<{ allowed: true } | { allowed: false; reason: string }>;
  fundsLocationLabel(ctx: { viewer: Party; state: 'held' | 'released' | 'refunding' }): { key: string; text: string };
}
export interface PostPayoutRecoveryPolicy extends OpenPolicy {
  plan(i: { dealId: Uuid; refund: Kobo; paidOut: { payoutId: Uuid; party: Exclude<Party, 'renter'>; recipientId: Uuid | null; amount: Kobo }[] }): Promise<{
    refundRenterNow: boolean; recoveries: { payoutId: Uuid; amount: Kobo; method: 'offset_future_payouts' | 'partner_request' | 'manual' }[]; sanctionsAfterDays: number | null; sanctions: ('pause_new_mandates' | 'pause_new_listings')[];
  }>;
}
export interface FeeVatPolicy extends OpenPolicy {
  /** Must never change `gross`: the frozen line is what was agreed. */
  breakdown(gross: Kobo, line: 'renter_service_fee' | 'landlord_fee', at: Date): { gross: Kobo; net: Kobo; vat: Kobo; vatBps: Bps; treatment: 'inclusive' | 'none'; showOnReceipt: boolean };
  /** Called only while a new terms version is being built. Returns [] unless VAT turns out to be charged on top. */
  extraLines(feeLines: TermsLine[], at: Date): TermsLine[];
}

export const DEAL_STATUSES = ['INQUIRY','NEGOTIATING','TERMS_PENDING_LANDLORD','AWAITING_PAYMENT','PAYMENT_PROCESSING','PAYMENT_EXPIRED','FUNDED','CANCELLATION_REQUESTED','DISPUTED','AWAITING_MOVE_IN_CONFIRMATION','RELEASE_APPROVED','SETTLEMENT_PROCESSING','PAYOUT_FAILED','SETTLEMENT_EXCEPTION','SETTLED','REFUND_PENDING','REFUNDED','PARTIALLY_REFUNDED','CLOSED_PASSED','CLOSED_BEFORE_PAYMENT'] as const;
export type DealStatus = (typeof DEAL_STATUSES)[number];

// ── Additions by prompt 00 to the given contracts (additive; see docs/handoff.md) ──
// Declaration merging keeps the block above exactly as specified.

export interface InspectionPort {
  /** T3 needs "completed"; hasConfirmedOnDeal() can't tell completed from confirmed (G-43). */
  hasCompletedOnDeal(dealId: Uuid, tx?: Tx): Promise<boolean>;
}
export interface BidView { id: Uuid; dealId: Uuid; side: 'renter' | 'landlord_side'; status: string; annualRent: Kobo; moveInOn: string; expiresAt: Date }
export interface DealPort {
  /** T5 checks the bid before it is marked accepted (G-43). */
  getBid(bidId: Uuid, tx?: Tx): Promise<BidView | null>;
}
export interface CaseDecisionView {
  id: Uuid; caseId: Uuid; dealId: Uuid | null; outcome: 'release' | 'refund'; refundAmount: Kobo | null;
  approvalStatus: 'not_required' | 'pending' | 'approved' | 'rejected'; decidedBy: Uuid; approvedBy: Uuid | null;
}
export interface CasePort {
  /** T20 to T22, T32 and T33 read the written decision instead of trusting the caller (G-43). */
  getDecision(decisionId: Uuid, tx?: Tx): Promise<CaseDecisionView | null>;
}
export interface ApprovalView { id: Uuid; kind: string; payload: unknown; status: string; makerId: Uuid; checkerId: Uuid | null }
/** Maker-checker requests. Bound by 12. */
export interface ApprovalPort { get(id: Uuid, tx?: Tx): Promise<ApprovalView | null> }

// ── Additions by prompt 02 (additive; see docs/handoff.md) ──
export interface RenterPreferences { areaIds: Uuid[]; budgetMin: Kobo | null; budgetMax: Kobo | null; bedrooms: number[] }
export interface IdentityPort {
  /** For the renter's own ranking only. It ignores the sharing choice, so never show it to anyone else. */
  preferences(userId: Uuid): Promise<RenterPreferences | null>;
}
export interface SponsoredPort {
  /** Every listing with a running boost, wherever it is. Discovery filters these itself. */
  boostedIds(at: Date): Promise<Uuid[]>;
}
export interface DealPort {
  /** Deals on a listing that haven't ended. */
  openOnListing(listingId: Uuid, tx?: Tx): Promise<{ id: Uuid; status: DealStatus; renterId: Uuid }[]>;
}
export interface ListingPort {
  /**
   * Call in the transaction that starts, changes or ends a mandate. It copies the agent and commission that prices in search
   * are worked out from. goLiveIfApproved() does this too; `mandate.ended` is also handled, as a safety net.
   */
  mandateChanged(id: Uuid, tx: Tx): Promise<void>;
}

// ── Additions by prompt 03 (additive; see docs/handoff.md) ──
export interface InspectionHours { gapMinutes: number; hours: { weekday: number; opens: string; closes: string }[] }   // Lagos time, 0 is Sunday
export interface IdentityPort {
  /** When a landlord or agent shows homes, and the gap they keep between visits. */
  inspectionHours(userId: Uuid, tx?: Tx): Promise<InspectionHours>;
  /** The areas an agent works in. */
  agentAreas(userId: Uuid): Promise<Uuid[]>;
}
export interface ListingForDeal { /** Why it is paused, or `report` on a home reported while held (G-71). */ pauseReason?: string | null }
/** Safe to show to any signed-in person: no address, no exact pin, no private minimum. */
export interface ListingSummary {
  id: Uuid; ownerId: Uuid; status: string; title: string; areaId: Uuid | null; areaName: string; bedrooms: number | null; bathrooms: number | null; annualRent: Kobo | null; createdAt: Date;
}
export interface ListingPort {
  /** Deleted listings too, so old deals keep their title. Order is not kept. */
  summaries(ids: Uuid[]): Promise<ListingSummary[]>;
  /** Homes that want an agent and have none. Those in `areaIds` come first, then the newest. */
  seekingAgent(i: { areaIds: Uuid[]; exceptOwner: Uuid; limit: number; after: { inArea: boolean; createdAt: Date; id: Uuid } | null }): Promise<(ListingSummary & { inArea: boolean })[]>;
  /** The public pin, a few hundred metres off. */
  approximateLocation(id: Uuid): Promise<{ lat: number; lng: number } | null>;
  /** Takes the locks that going live needs, in the right order. Call before a mandate starts. */
  lockForMandate(id: Uuid, agentId: Uuid | null, tx: Tx): Promise<ListingForDeal>;
  /** After lockForMandate(). */
  setShowingMode(id: Uuid, mode: 'agent' | 'direct', by: Actor, tx: Tx): Promise<void>;
}
export interface DealMessageForCase { id: Uuid; senderId: Uuid | null; kind: string; text: string | null; masked: boolean; payload: unknown; createdAt: Date }
export interface DealPort {
  /** For case staff only: contact details as they were typed. The caller authorises and audits first. */
  messagesForCase(dealId: Uuid): Promise<DealMessageForCase[]>;
}
export interface InspectionForViewer { id: Uuid; dealId: Uuid; status: string; startsAt: Date; endsAt: Date; title: string; areaName: string; addressLine: string | null }
export interface InspectionPort {
  /** For a reminder or a calendar file. Ask when sending: `addressLine` is null unless this person may see it at that moment. Null if they have no part in it. */
  forViewer(inspectionId: Uuid, userId: Uuid): Promise<InspectionForViewer | null>;
}

// ── Additions by prompt 04 (additive; see docs/handoff.md) ──
export interface DealPort {
  /** Everyone in the deal now. An agent whose mandate no longer covers it is left out (E7). */
  parties(dealId: Uuid, tx?: Tx): Promise<{ userId: Uuid; role: Role }[]>;
}
export interface TermsView {
  proposedBy?: 'system' | 'landlord' | 'renter'; tenancyStart?: string | null; tenancyEnd?: string | null; landlordApprovedAt?: Date | null; renterAgreedAt?: Date | null;
}
export interface TermsPort {
  /** Terms the renter has proposed and the landlord hasn't answered (E25). They bind nobody. */
  proposal(dealId: Uuid, tx?: Tx): Promise<TermsView | null>;
}

// ── Additions by prompt 05 (additive; see docs/handoff.md) ──
export interface DealPort {
  /** For jobs: deals in one of these states, oldest first. `payByBefore` and `moveInBy` narrow it to what is due. */
  idsInStatus(statuses: DealStatus[], due?: { payByBefore?: Date; moveInBy?: string }): Promise<Uuid[]>;
}
export interface CasePort {
  /** What kind of cases block release now. Only an automatic `move_in_unconfirmed` case lets a late confirmation through (G-03). */
  blockingKinds(dealId: Uuid, tx: Tx): Promise<CaseKind[]>;
}
export interface PaymentsPort {
  /** After a database restore, before money jobs start again: every stored partner event since then, in order. Repeats change nothing. */
  replayEvents(since: Date, by: Actor, reason: string): Promise<number>;
}

// ── Additions by prompt 06 (additive; see docs/handoff.md) ──
export interface IdentityPort {
  /** Lifts a sign-in lock, and only that: a suspended account stays suspended. True if it was locked. */
  restoreSignIn(userId: Uuid, reason: string, by: Actor, tx: Tx): Promise<boolean>;
  /** A staff account that can still sign in, or null. */
  activeStaff(staffId: Uuid, tx?: Tx): Promise<{ id: Uuid; roles: StaffRole[] } | null>;
  /** Users this staff member is related to, so may not act for or against (4.4). */
  relatedUsers(staffId: Uuid, tx?: Tx): Promise<Uuid[]>;
}
export interface PaymentsPort {
  /** heldForDeal() for many deals at once. A deal with nothing held is left out. */
  heldForDeals(dealIds: Uuid[]): Promise<Map<Uuid, Kobo>>;
}

/** Prompt 01 binds the real one. Until then every call is unauthenticated. */
export interface Session { actor: Extract<Actor, { type: 'user' | 'staff' }>; accountStatus: string }
export interface SessionPort {
  /** `allowRevoked` is for signing out again after a lost response; nothing else may use it. */
  verify(bearerToken: string, o?: { allowRevoked?: boolean }): Promise<Session | null>;
  /** Asked again before each realtime event, so a revoked or suspended session stops at once. */
  isLive(sessionId: Uuid): Promise<boolean>;
  verifyStepUp(token: string, actor: Actor): Promise<boolean>;
}

export interface Ports {
  sessions: SessionPort; identity: IdentityPort; verification: VerificationPort; listings: ListingPort; sponsored: SponsoredPort;
  mandates: MandatePort; inspections: InspectionPort; deals: DealPort; terms: TermsPort; payments: PaymentsPort;
  settlement: SettlementPort; payoutAccounts: PayoutAccountPort; cases: CasePort; approvals: ApprovalPort;
  entitlements: EntitlementPort; reviews: ReviewPort; comms: CommsPort;
}
export interface OpenPolicies { custody: CustodyPolicy; postPayoutRecovery: PostPayoutRecoveryPolicy; feeVat: FeeVatPolicy }

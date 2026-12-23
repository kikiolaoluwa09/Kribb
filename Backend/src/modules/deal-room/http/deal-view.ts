import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DEAL_STATUSES, type DealStatus, type Kobo, type Uuid } from '../../../contracts/index.js';
import { stageFor, statusView, type NextAction } from '../../../domain/deal/states.js';
import { mayShowPhone } from '../../../policies/disclosure.js';
import { defineView } from '../../../policies/serializer.js';
import { moneyView, toMoney } from '../../../policies/terms-view.js';
import { schema } from '../../../platform/db/index.js';
import { subtract, toWire, wireMoney, ZERO } from '../../../platform/money/index.js';
import { deadline } from '../../../platform/time/index.js';
import type { Deal, User } from '../room.js';
import type { Services } from '../services.js';
import { BID_STATUSES, OPEN_VISIT, VISIT_STATUSES, type Bid, type Visit } from '../status.js';
import { day, homeBrief, homesOf, iso, nameOf, toHome, when } from './common.js';

const role = z.enum(['renter', 'landlord', 'agent']);
const point = z.object({ lat: z.number(), lng: z.number() });
const moment = z.object({ at: when, display_lagos: z.string() });
const NEXT = ['book_inspection', 'reply', 'make_offer', 'review_offer', 'approve_terms', 'agree_and_pay', 'confirm_move_in', 'respond_to_cancellation', 'respond_to_case', 'fix_payout_account', 'leave_review'] as const satisfies readonly NonNullable<NextAction>[];
const headline = { stage: z.enum(['inspect', 'negotiate', 'review_and_pay', 'paid_to_partner', 'move_in']).nullable(), status_label: z.string(), headline: z.string(), next_action: z.enum(NEXT).nullable() };

export const dealState = z.object({ id: z.uuid(), reference: z.string(), status: z.enum(DEAL_STATUSES), version: z.int() }).meta({ id: 'DealState' });
export const toDealState = (r: Deal): z.infer<typeof dealState> => ({ id: r.id, reference: r.reference, status: r.status as DealStatus, version: r.version });

export const bidView = z.object({
  id: z.uuid(), number: z.int(), side: z.enum(['renter', 'landlord_side']), mine: z.boolean().describe('Made by my side'), annual_rent: wireMoney, move_in_on: day, note: z.string().nullable(), status: z.enum(BID_STATUSES), expires: moment, created_at: when,
  below_private_minimum: wireMoney.nullable().optional().describe('Only for the landlord: how far below their own private minimum it is'),
}).meta({ id: 'Bid' });
type BidModel = z.infer<typeof bidView>;
const shared = ['id', 'number', 'side', 'mine', 'annual_rent', 'move_in_on', 'note', 'status', 'expires', 'created_at'] as const satisfies readonly (keyof BidModel)[];
/** R9, E17: only the landlord's list has the gap. */
const bidFor = defineView<BidModel>()({ renter: shared, agent: shared, landlord: [...shared, 'below_private_minimum'] });

export const visitView = z.object({
  id: z.uuid(), status: z.enum(VISIT_STATUSES), starts: moment, ends: moment, reply_by: moment.nullable(), suggested: z.array(moment).describe('Times the host offered instead'), decline_reason: z.string().nullable(), no_show_by: z.enum(['renter', 'host']).nullable(), i_am_host: z.boolean(),
}).meta({ id: 'Inspection' });

const person = z.object({ id: z.uuid(), role, first_name: z.string().nullable(), is_me: z.boolean(), phone: z.string().optional().describe('Only once payment is confirmed') });
export const dealPage = z.object({
  ...dealState.shape, ...headline, home: homeBrief.nullable(),
  location: z.object({ exact: z.boolean(), pin: point.nullable(), address_line: z.string().nullable() }).describe('Approximate for the renter until an inspection is confirmed, and again if it is cancelled or moved'),
  participants: z.array(person), active_bid: bidView.nullable(), bids: z.array(bidView), inspections: z.array(visitView),
  terms: z.object({ current_version: z.int().nullable(), agreed_version: z.int().nullable(), proposed_version: z.int().nullable().describe('What the renter has proposed and the landlord hasn’t answered'), pay_by: moment.nullable() }),
  money: moneyView.nullable().describe('The terms in force, once there are any'), move_in_on: day.nullable(), paused_for_checks: z.boolean().describe('Nothing moves forward until Kribb has finished checking this home'),
  priority: z.boolean().optional().describe('For the landlord and agent: this renter has a Priority pass'), created_at: when, closed_at: when.nullable(),
}).meta({ id: 'Deal' });
export type DealPage = z.infer<typeof dealPage>;
const everyone = ['id', 'reference', 'status', 'version', 'stage', 'status_label', 'headline', 'next_action', 'home', 'location', 'participants', 'active_bid', 'bids', 'inspections', 'terms', 'money', 'move_in_on', 'paused_for_checks', 'created_at', 'closed_at'] as const satisfies readonly (keyof DealPage)[];
const pageFor = defineView<DealPage>()({ renter: everyone, landlord: [...everyone, 'priority'], agent: [...everyone, 'priority'] });
export const dealCard = z.object({ ...dealState.shape, ...headline, home: homeBrief.nullable(), renter: z.object({ id: z.uuid(), first_name: z.string().nullable() }), priority: z.boolean().optional(), paused_for_checks: z.boolean(), last_activity_at: when }).meta({ id: 'DealCard' });

export const toVisit = async (s: Services, viewer: { id: Uuid }, r: Visit): Promise<z.infer<typeof visitView>> => {
  const status = await s.status.visit(r);
  return {
    id: r.id, status, starts: deadline(r.startsAt), ends: deadline(r.endsAt), reply_by: (status === 'requested' || status === 'suggested') && r.replyBy ? deadline(r.replyBy) : null,
    suggested: status === 'suggested' ? ((r.suggestedSlots ?? []) as string[]).map((x) => deadline(new Date(x))) : [], decline_reason: r.declineReason, no_show_by: r.noShowBy as 'renter' | null, i_am_host: r.approverId === viewer.id,
  };
};
export const toBid = async (s: Services, viewer: User, r: Bid, privateMinimum: Kobo | null): Promise<BidModel> => {
  const gap = privateMinimum === null ? ZERO : subtract(privateMinimum, r.annualRent);
  return bidFor(viewer.role, {
    id: r.id, number: r.number, side: r.side as 'renter', mine: (r.side === 'renter') === (viewer.role === 'renter'), annual_rent: toWire(r.annualRent), move_in_on: r.moveInOn, note: r.note, status: await s.status.bid(r), expires: deadline(r.expiresAt), created_at: r.createdAt!.toISOString(),
    below_private_minimum: gap > 0 ? toWire(gap) : null,
  });
};

/** The table's next step, narrowed by what is already on the way. */
const nextAction = (deal: Deal, viewer: User, action: NextAction, bid: BidModel | null, visits: z.infer<typeof visitView>[]): NextAction => {
  if (deal.heldForReportAt) return null;
  if (deal.status === 'NEGOTIATING') return bid ? (bid.mine ? null : 'review_offer') : viewer.role === 'renter' ? 'make_offer' : null;
  if (deal.status !== 'INQUIRY' || viewer.role !== 'renter') return action;
  if (visits.some((x) => x.status === 'completed')) return 'make_offer';
  const open = visits.find((x) => OPEN_VISIT.includes(x.status));
  return open ? (open.status === 'suggested' ? 'reply' : null) : action;
};

/** Everything is decided here for this viewer and this request; nothing is cached. The caller has checked `deal.view`. */
export const toDealPage = async (s: Services, viewer: User, deal: Deal): Promise<DealPage> => {
  const { ctx, room } = s;
  const { bids, inspections } = schema;
  const status = deal.status as DealStatus;
  const [homes, exact, approximate, parties, bidRows, visitRows, people, privateMinimum, terms, proposal] = await Promise.all([
    homesOf(ctx, [deal.listingId]), room.exactPlace(deal, viewer.id), ctx.ports.listings.approximateLocation(deal.listingId), room.parties(deal),
    ctx.db.primary.select().from(bids).where(eq(bids.dealId, deal.id)).orderBy(asc(bids.number)), ctx.db.primary.select().from(inspections).where(eq(inspections.dealId, deal.id)).orderBy(asc(inspections.createdAt), asc(inspections.id)),
    ctx.db.primary.select().from(schema.dealParticipants).where(and(eq(schema.dealParticipants.dealId, deal.id), eq(schema.dealParticipants.role, 'renter'))),
    viewer.role === 'landlord' ? ctx.ports.listings.privateMinimumFor(viewer, deal.listingId) : null,
    deal.currentTermsVersion === null ? null : ctx.ports.terms.get(deal.id, deal.currentTermsVersion), deal.currentTermsVersion === null ? null : ctx.ports.terms.proposal(deal.id),
  ]);
  const phones = mayShowPhone({ isLiveParty: parties.some((x) => x.userId === viewer.id) }, status);
  const [allBids, visits, participants] = await Promise.all([
    Promise.all(bidRows.map((r) => toBid(s, viewer, r, privateMinimum))), Promise.all(visitRows.map((r) => toVisit(s, viewer, r))),
    Promise.all(parties.map(async (x) => ({ id: x.userId, role: x.role, first_name: await nameOf(ctx, x.userId), is_me: x.userId === viewer.id, ...(phones && x.userId !== viewer.id ? { phone: await ctx.ports.identity.revealPhone(x.userId, 'deal_party') } : {}) }))),
  ]);
  const active = allBids.find((x) => x.status === 'active') ?? null;
  const words = statusView(status, viewer.role, { moveInOn: deal.moveInOn });
  const home = homes.get(deal.listingId);
  return pageFor(viewer.role, {
    ...toDealState(deal), stage: stageFor(status), ...words, next_action: nextAction(deal, viewer, words.next_action, active, visits), home: home ? toHome(home) : null,
    location: { exact: exact !== null, pin: exact ? { lat: exact.lat, lng: exact.lng } : approximate, address_line: exact?.addressLine ?? null },
    participants, active_bid: active, bids: allBids, inspections: visits, terms: { current_version: deal.currentTermsVersion, agreed_version: deal.agreedTermsVersion, proposed_version: proposal?.version ?? null, pay_by: deal.payBy ? deadline(deal.payBy) : null },
    money: terms && toMoney(viewer.role, terms, privateMinimum),
    move_in_on: deal.moveInOn, paused_for_checks: deal.heldForReportAt !== null, priority: people[0]?.priority ?? false, created_at: deal.createdAt.toISOString(), closed_at: iso(deal.closedAt),
  });
};

import { and, desc, eq, inArray, isNull, lte, notInArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Actor, BidView, DealMessageForCase, DealStatus, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import type { DealEvent } from '../../domain/deal/transitions.js';
import { TERMINAL } from '../../domain/deal/states.js';
import { patchDeal } from '../../domain/deal/transition-deal.js';
import { mayShowPhone } from '../../policies/disclosure.js';
import { redact } from '../../platform/audit/index.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { afterCursor, decodeCursor } from '../../platform/http/pagination.js';
import { addDays } from '../../platform/time/index.js';
import type { Inspections } from './inspections.js';
import type { Mandates } from './mandates.js';
import { system, type Deal, type MessageKind, type Room, type User } from './room.js';
import { maskContacts, withoutContacts } from './text.js';

const { deals: d, dealParticipants: p, dealMessages: msg, bids: b } = schema;
export type Message = typeof msg.$inferSelect;
const ENDED = [...TERMINAL];
/** T30 may close these. */
const BEFORE_APPROVAL: readonly string[] = ['INQUIRY', 'NEGOTIATING', 'TERMS_PENDING_LANDLORD'];
/** E21: a scam report stops these. Paid deals go to the case team instead. */
const BEFORE_PAYMENT: readonly string[] = [...BEFORE_APPROVAL, 'AWAITING_PAYMENT', 'PAYMENT_PROCESSING'];
/** Closed without a payment: the chat goes after a while. */
const UNPAID_ENDINGS: readonly string[] = ['CLOSED_PASSED', 'CLOSED_BEFORE_PAYMENT', 'PAYMENT_EXPIRED'];

/** Opening a deal, talking in it, and leaving it. */
export const createDeals = (ctx: AppContext, room: Room, mandates: Mandates, visits: Inspections) => {
  const openOnListing = async (listingId: Uuid, tx?: Tx) =>
    (await ctx.db.on(tx).select({ id: d.id, status: d.status, renterId: d.renterId }).from(d).where(and(eq(d.listingId, listingId), notInArray(d.status, ENDED))).orderBy(d.id)).map((r) => ({ ...r, status: r.status as DealStatus }));
  const hasPass = async (renterId: Uuid) => (await ctx.ports.entitlements.can(renterId, 'early_access', ctx.clock.now())).allowed;

  // ── Opening ─────────────────────────────────────────────────
  const start = async (tx: Tx, actor: User, renterId: Uuid, listingId: Uuid, event: DealEvent): Promise<Deal> => {
    await mandates.holdHome(tx, listingId);
    const listing = await ctx.ports.listings.getForDeal(listingId, tx);
    if (!listing) throw fail('NOT_FOUND');
    const mine = (await openOnListing(listingId, tx)).find((x) => x.renterId === renterId);
    if (mine) throw fail('DEAL_ALREADY_OPEN', { deal_id: mine.id });
    if (listing.status === 'on_hold' || listing.status === 'unavailable') throw fail('LISTING_HELD');
    const dealId = newId();
    await ctx.transitionDeal(tx, { dealId, event, actor, context: { listingId, ...(actor.id === renterId ? {} : { renterId }) } });
    if (await hasPass(renterId)) await q(tx).update(p).set({ priority: true }).where(and(eq(p.dealId, dealId), eq(p.userId, renterId)));
    return room.lock(tx, dealId);
  };
  const open = async (tx: Tx, actor: User, listingId: Uuid, event: DealEvent): Promise<Deal> => {
    await ctx.authorize(actor, 'inquiry.start', { context: { accountStatus: 'active' }, entity: { type: 'listing', id: listingId }, tx });
    return start(tx, actor, actor.id, listingId, event);
  };
  /** For 08. It checks first that the renter agreed to hear from agents. */
  const openFromLead = async (tx: Tx, i: { agent: Actor; renterId: Uuid; listingId: Uuid; message: string }): Promise<Uuid> => {
    const { agent } = i;
    if (agent.type !== 'user' || agent.role !== 'agent') throw fail('ROLE_NOT_ALLOWED');
    // The home must be one this renter could open themselves: early access still belongs to pass holders.
    if (!(await ctx.ports.listings.isVisibleTo({ type: 'user', id: i.renterId, role: 'renter', sessionId: i.renterId }, i.listingId, ctx.clock.now()))) throw fail('NOT_FOUND');
    const deal = await start(tx, agent, i.renterId, i.listingId, 'lead_contacted');
    await write(tx, deal, agent.id, i.message);
    return deal.id;
  };

  // ── Chat ────────────────────────────────────────────────────
  /** Before payment is confirmed, contact and bank details are hidden and the original is kept, encrypted, for case staff. */
  const write = async (tx: Tx, deal: Deal, senderId: Uuid, text: string): Promise<Message> => {
    const { text: body, masked } = mayShowPhone({ isLiveParty: true }, deal.status as DealStatus) ? { text, masked: false } : maskContacts(text);
    if (masked) ctx.telemetry.maskedMessages.inc();
    return room.addMessage(tx, deal, { kind: 'text', senderId, body, ...(masked ? { originalEnc: await ctx.crypto.encrypt(text, 'deal_message') } : {}) });
  };
  const send = async (tx: Tx, actor: User, dealId: Uuid, text: string): Promise<Message> => {
    const deal = await room.lock(tx, dealId);
    await room.authorize(actor, 'deal.take_part', deal, { tx });
    if (TERMINAL.has(deal.status as DealStatus)) throw fail('STATE_CHANGED', { current_state: deal.status });
    return write(tx, deal, actor.id, text);
  };
  const messages = async (actor: User, dealId: Uuid, accountStatus: string, i: { limit: number; cursor?: string | undefined }): Promise<{ deal: Deal; rows: Message[] }> => {
    const deal = await room.get(dealId);
    await room.authorize(actor, 'deal.view', deal, { accountStatus, open: !TERMINAL.has(deal.status as DealStatus) });
    const now = ctx.clock.now();
    if (UNPAID_ENDINGS.includes(deal.status) && deal.closedAt && now >= addDays(deal.closedAt, await ctx.config.getConfig('deal.chat_days_after_close', now))) throw fail('NOT_FOUND');
    const rows = await ctx.db.primary.select().from(msg).where(and(eq(msg.dealId, dealId), afterCursor(decodeCursor('newest', i.cursor), msg.createdAt, msg.id, 'desc'))).orderBy(desc(msg.createdAt), desc(msg.id)).limit(i.limit + 1);
    return { deal, rows };
  };
  const messagesForCase = async (dealId: Uuid): Promise<DealMessageForCase[]> => {
    const rows = await ctx.db.primary.select().from(msg).where(eq(msg.dealId, dealId)).orderBy(msg.createdAt, msg.id);
    return Promise.all(rows.map(async (r) => ({ id: r.id, senderId: r.senderId, kind: r.kind, text: r.originalEnc ? await ctx.crypto.decrypt(r.originalEnc, 'deal_message') : r.body, masked: r.masked, payload: r.payload, createdAt: r.createdAt })));
  };
  /** Payloads from other modules reach everyone in the deal, so anything that looks private is dropped here too. */
  const systemMessage = async (tx: Tx, dealId: Uuid, kind: MessageKind, payload: unknown): Promise<void> => { await room.addMessage(tx, await room.get(dealId, tx), { kind, payload: redact(payload) }); };

  // ── Going on, or leaving ────────────────────────────────────
  /** No offer or visit outlives its deal. Cancelling a confirmed visit also hides the address again. */
  const closeOut = async (tx: Tx, deal: Deal) => {
    await q(tx).update(b).set({ status: 'closed' }).where(and(eq(b.dealId, deal.id), eq(b.status, 'active')));
    await visits.closeAll(tx, deal);
  };
  const proceed = async (tx: Tx, actor: User, dealId: Uuid, expectedVersion?: number): Promise<Deal> => {
    const deal = await room.lock(tx, dealId);
    await room.authorize(actor, 'deal.decide', deal, { tx });
    await room.assertNotReported(deal, tx);
    await ctx.transitionDeal(tx, { dealId, event: 'proceed', actor, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
    await room.addMessage(tx, deal, { kind: 'system', payload: { event: 'renter_going_ahead' } });
    return room.get(dealId, tx);
  };
  const pass = async (tx: Tx, actor: User, dealId: Uuid, reason?: string, expectedVersion?: number): Promise<Deal> => {
    const deal = await room.lock(tx, dealId);
    await room.authorize(actor, 'deal.decide', deal, { tx });
    const said = withoutContacts(reason);
    await ctx.transitionDeal(tx, { dealId, event: 'pass', actor, context: said ? { reason: said } : {}, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
    await closeOut(tx, deal);
    await room.addMessage(tx, deal, { kind: 'system', payload: { event: 'renter_passed' } });
    return room.get(dealId, tx);
  };

  // ── What happens to the home ────────────────────────────────
  /** Reads the listing as it is now instead of trusting the event, so late or repeated events end in the same place. */
  const followListing = async (listingId: Uuid): Promise<void> => {
    for (const { id } of await openOnListing(listingId)) await ctx.db.tx(async (tx) => {
      const deal = await room.lock(tx, id);
      const [listing, [seen]] = [await ctx.ports.listings.getForDeal(listingId, tx), await ctx.ports.listings.summaries([listingId])];
      const status = listing?.status ?? seen?.status;
      if (status && ['archived', 'rejected', 'let'].includes(status)) {
        if (!BEFORE_APPROVAL.includes(deal.status)) return;
        await ctx.transitionDeal(tx, { dealId: id, event: 'listing_closed', actor: system('deals.listing_closed'), context: { reason: status } });
        await closeOut(tx, deal);
        await room.addMessage(tx, deal, { kind: 'system', payload: { event: 'home_no_longer_available' } });
        return;
      }
      const reported = listing?.pauseReason === 'report';
      if (!BEFORE_PAYMENT.includes(deal.status) || reported === (deal.heldForReportAt !== null)) return;
      await patchDeal(tx, id, { heldForReportAt: reported ? ctx.clock.now() : null });
      await ctx.audit(tx, { actor: system('deals.listing_reported'), action: reported ? 'deal.held_for_report' : 'deal.report_cleared', entity: { type: 'deal', id } });
      await room.addMessage(tx, deal, { kind: 'system', payload: { event: reported ? 'paused_for_checks' : 'checks_finished' } });
    });
  };
  /** 5.3: a pass that starts or ends moves the renter's open deals up or down for the people answering them. */
  const followPass = async (renterId: Uuid): Promise<void> => {
    const priority = await hasPass(renterId);
    await ctx.db.primary.update(p).set({ priority }).where(and(eq(p.userId, renterId), eq(p.role, 'renter'), inArray(p.dealId, ctx.db.primary.select({ id: d.id }).from(d).where(and(eq(d.renterId, renterId), notInArray(d.status, ENDED))))));
  };

  // ── Reading ─────────────────────────────────────────────────
  const r = alias(p, 'renter_row');
  /** Pass holders first for the people answering, then whoever wrote last. */
  const list = async (actor: User, accountStatus: string, i: { state: 'active' | 'completed'; limit: number; cursor?: string | undefined }) => {
    if (accountStatus !== 'active' && i.state === 'completed') throw fail('ACCOUNT_SUSPENDED');
    const priority = actor.role === 'renter' ? sql<boolean>`(${r.priority} AND false)` : sql<boolean>`${r.priority}`;
    const activity = sql<string>`coalesce((SELECT max(x.created_at) FROM core.deal_messages x WHERE x.deal_id = ${d.id}), ${d.createdAt})`;
    const after = decodeCursor('newest', i.cursor);
    const [rank, at] = String(after?.value ?? '').split('|');
    if (after && (!/^[01]$/.test(rank!) || Number.isNaN(Date.parse(at ?? '')))) throw invalidField('cursor', 'invalid');
    return (await ctx.db.primary.select({ deal: d, priority, activity }).from(d)
      .innerJoin(p, and(eq(p.dealId, d.id), eq(p.userId, actor.id), eq(p.role, actor.role), isNull(p.accessEndedAt)))
      .innerJoin(r, and(eq(r.dealId, d.id), eq(r.role, 'renter')))
      .where(and(
        i.state === 'active' ? notInArray(d.status, ENDED) : inArray(d.status, ENDED), actor.role === 'agent' ? room.agentKeeps() : undefined,
        after ? sql`(${priority}, ${activity}, ${d.id}) < (${rank === '1'}::boolean, ${at}::timestamptz, ${after.id}::uuid)` : undefined,
      )).orderBy(desc(priority), desc(activity), desc(d.id)).limit(i.limit + 1)).map((x) => ({ ...x, activity: new Date(x.activity) }));
  };
  const isParty = async (dealId: Uuid, userId: Uuid) => { const deal = await room.find(dealId); return deal ? ((await room.parties(deal)).find((x) => x.userId === userId)?.role ?? null) : null; };
  const openDealIds = async (userId: Uuid): Promise<Uuid[]> => {
    const rows = await ctx.db.primary.select({ deal: d }).from(d).innerJoin(p, and(eq(p.dealId, d.id), eq(p.userId, userId), isNull(p.accessEndedAt))).where(notInArray(d.status, ENDED)).orderBy(d.id);
    return (await Promise.all(rows.map(async ({ deal }) => ((await room.audience(deal)).includes(userId) ? [deal.id] : [])))).flat();
  };
  const idsInStatus = async (statuses: DealStatus[], due: { payByBefore?: Date; moveInBy?: string } = {}): Promise<Uuid[]> =>
    (await ctx.db.primary.select({ id: d.id }).from(d).where(and(inArray(d.status, statuses), due.payByBefore ? lte(d.payBy, due.payByBefore) : undefined, due.moveInBy ? lte(d.moveInOn, due.moveInBy) : undefined)).orderBy(d.id)).map((x) => x.id);
  const bidView = (x: typeof b.$inferSelect): BidView => ({ id: x.id, dealId: x.dealId, side: x.side as BidView['side'], status: x.status, annualRent: x.annualRent, moveInOn: x.moveInOn, expiresAt: x.expiresAt });
  const getBid = async (id: Uuid, tx?: Tx): Promise<BidView | null> => { const [x] = await ctx.db.on(tx).select().from(b).where(eq(b.id, id)); return x ? bidView(x) : null; };
  /** The latest, because a landlord who turns the final terms down sends the deal back to bidding. */
  const acceptedBid = async (dealId: Uuid, tx?: Tx) => { const [x] = await ctx.db.on(tx).select().from(b).where(and(eq(b.dealId, dealId), eq(b.status, 'accepted'))).orderBy(desc(b.number)).limit(1); return x ? { annualRent: x.annualRent, moveInOn: x.moveInOn } : null; };

  return { open, openFromLead, openOnListing, write, send, messages, messagesForCase, systemMessage, proceed, pass, followListing, followPass, list, isParty, openDealIds, idsInStatus, getBid, acceptedBid };
};
export type Deals = ReturnType<typeof createDeals>;

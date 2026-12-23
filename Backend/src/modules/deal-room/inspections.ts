import { and, asc, eq, gte, inArray, isNull, lt, lte, ne, notInArray, sql } from 'drizzle-orm';
import type { DealStatus, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { TERMINAL } from '../../domain/deal/states.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addDays, addHours, addMinutes, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import type { Deal, Room, User } from './room.js';
import { clashes, isFree, nearestSlots, nextSlots, replyBy, slotsBetween, type Calendar } from './slots.js';
import { OPEN_VISIT, type Status, type Visit, type VisitStatus } from './status.js';
import { withoutContacts } from './text.js';

const { inspections: v, deals: d } = schema;
/** Until the renter has paid. */
const VISITABLE: readonly string[] = ['INQUIRY', 'NEGOTIATING', 'TERMS_PENDING_LANDLORD', 'AWAITING_PAYMENT'];
type VisitEvent = 'requested' | 'suggested' | 'confirmed' | 'declined' | 'rescheduled' | 'cancelled' | 'lapsed' | 'completed';

/**
 * Visits to a home. The person who shows it answers: the appointed agent, or the landlord without one (R22).
 * A visit costs nothing. The deal is locked first, then the host's calendar, so two renters can't take one slot.
 */
export const createInspections = (ctx: AppContext, room: Room, status: Status) => {
  const rulesNow = () => ctx.config.getConfig('inspection.rules', ctx.clock.now());

  // ── The host's calendar ─────────────────────────────────────
  const calendar = async (hostId: Uuid, o: { tx?: Tx; except?: Uuid } = {}): Promise<Calendar> => {
    const now = ctx.clock.now();
    const [rules, { hours, gapMinutes }] = await Promise.all([rulesNow(), ctx.ports.identity.inspectionHours(hostId, o.tx)]);
    const taken = await ctx.db.on(o.tx).select().from(v).where(and(eq(v.approverId, hostId), inArray(v.status, ['requested', 'confirmed']), gte(v.endsAt, addDays(now, -1)), o.except ? ne(v.id, o.except) : undefined));
    // A request nobody answered in time holds no slot, even before the job has lapsed it.
    const busy = (await Promise.all(taken.map(async (x) => (OPEN_VISIT.includes(await status.visit(x)) ? [x] : [])))).flat();
    return { hours, gapMinutes, busy, rules, now };
  };
  const lockHost = (tx: Tx, hostId: Uuid) => q(tx).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`inspection:${hostId}`}, 0))`);
  /** E18. */
  const assertFree = async (tx: Tx, hostId: Uuid, start: Date, except?: Uuid) => {
    await lockHost(tx, hostId);
    const c = await calendar(hostId, { tx, ...(except ? { except } : {}) });
    if (!isFree(start, c)) throw fail('SLOT_UNAVAILABLE', { next_slots: nextSlots(start, c).map((s) => s.toISOString()) });
  };

  // ── One visit ───────────────────────────────────────────────
  const facts = (x: Visit) => ({ deal_id: x.dealId, inspection_id: x.id, starts_at: x.startsAt.toISOString() });
  const about = async (tx: Tx, deal: Deal, x: Visit) => ({ aggregate: 'deal' as const, aggregateId: deal.id, dealId: deal.id, audience: await room.audience(deal, tx), payload: facts(x) });
  /** Neither the message nor the event says where the home is. */
  const tell = async (tx: Tx, deal: Deal, x: Visit, event: VisitEvent, senderId?: Uuid) => {
    await room.addMessage(tx, deal, { kind: 'inspection', senderId: senderId ?? null, payload: { event, inspection_id: x.id, starts_at: x.startsAt.toISOString() } });
    await ctx.emit(tx, { type: `inspection.${event}`, ...(await about(tx, deal, x)) });
    ctx.telemetry.inspections.inc({ event });
  };
  const set = async (tx: Tx, id: Uuid, fields: Partial<Visit>): Promise<Visit> => (await q(tx).update(v).set(fields).where(eq(v.id, id)).returning())[0]!;
  const lapse = async (tx: Tx, deal: Deal, x: Visit) => tell(tx, deal, await set(tx, x.id, { status: 'lapsed' }), 'lapsed');
  const complete = async (tx: Tx, deal: Deal, x: Visit) => tell(tx, deal, await set(tx, x.id, { status: 'completed', completedAt: ctx.clock.now() }), 'completed');

  /** Locks the deal, then the visit. */
  const load = async (tx: Tx, id: Uuid): Promise<{ visit: Visit; deal: Deal; now: VisitStatus }> => {
    const [first] = await q(tx).select({ dealId: v.dealId }).from(v).where(eq(v.id, id));
    if (!first) throw fail('NOT_FOUND');
    const deal = await room.lock(tx, first.dealId);
    const [visit] = await q(tx).select().from(v).where(eq(v.id, id)).for('update');
    return { visit: visit!, deal, now: await status.visit(visit!) };
  };
  /** The renter, or whoever answers for the home. */
  const eitherSide = async (tx: Tx, actor: User, deal: Deal) => {
    if (!(await room.audience(deal, tx)).includes(actor.id)) throw fail('NOT_A_PARTY');
    await room.authorize(actor, actor.role === 'renter' ? 'deal.decide' : 'inspection.respond', deal, { tx });
  };
  const assertStatus = (now: VisitStatus, ...allowed: VisitStatus[]) => {
    if (now === 'lapsed') throw fail('OFFER_EXPIRED');
    if (!allowed.includes(now)) throw fail('STATE_CHANGED', { current_state: now });
  };
  const assertBefore = (x: Visit) => { if (ctx.clock.now() >= x.startsAt) throw fail('STATE_CHANGED', { inspection: 'started' }); };
  const waiting = async (start: Date): Promise<Partial<Visit>> => ({ replyBy: replyBy(start, ctx.clock.now(), (await rulesNow()).late_reply_minutes), confirmedAt: null, dayReminderAt: null, soonReminderAt: null });
  const endOf = async (start: Date) => addMinutes(start, (await rulesNow()).duration_minutes);

  // ── Asking ──────────────────────────────────────────────────
  /** The caller holds the deal's lock. */
  const place = async (tx: Tx, actor: User, deal: Deal, start: Date): Promise<Visit> => {
    await room.authorize(actor, 'deal.decide', deal, { tx });
    if (!VISITABLE.includes(deal.status)) throw fail('STATE_CHANGED', { current_state: deal.status });
    await room.assertCanMove(deal, tx);
    const [open] = await q(tx).select().from(v).where(and(eq(v.dealId, deal.id), inArray(v.status, OPEN_VISIT))).for('update');
    if (open) {
      const now = await status.visit(open);
      if (now === 'lapsed') await lapse(tx, deal, open);
      else if (now === 'completed') await complete(tx, deal, open);
      else throw fail('STATE_CHANGED', { inspection: open.status, inspection_id: open.id });
    }
    const host = await room.approver(deal, tx);
    await assertFree(tx, host.userId, start);
    const [visit] = await q(tx).insert(v).values({ id: newId(), dealId: deal.id, approverId: host.userId, startsAt: start, endsAt: await endOf(start), status: 'requested', createdAt: ctx.clock.now(), ...(await waiting(start)) }).returning();
    await tell(tx, deal, visit!, 'requested', actor.id);
    return visit!;
  };
  const request = async (tx: Tx, actor: User, dealId: Uuid, start: Date) => place(tx, actor, await room.lock(tx, dealId), start);

  // ── Answering ───────────────────────────────────────────────
  /** Every answer is given by whoever hosts now, who may not be the person first asked. */
  const answering = async (tx: Tx, actor: User, id: Uuid, ...allowed: VisitStatus[]) => {
    const x = await load(tx, id);
    await eitherSide(tx, actor, x.deal);
    assertStatus(x.now, ...allowed);
    return { ...x, host: (await room.approver(x.deal, tx)).userId };
  };
  /** R10: from here on this renter, and no other, may see the exact place. */
  const confirm = async (tx: Tx, actor: User, id: Uuid): Promise<Visit> => {
    const { visit, deal, host } = await answering(tx, actor, id, 'requested');
    assertBefore(visit);
    await room.assertCanMove(deal, tx);
    await lockHost(tx, host);
    // A new host may already have a visit then. The hours aren't checked: they can choose to work late.
    const c = await calendar(host, { tx, except: id });
    if (clashes(visit.startsAt, visit.endsAt, c)) throw fail('SLOT_UNAVAILABLE', { next_slots: nextSlots(visit.startsAt, c).map((s) => s.toISOString()) });
    const next = await set(tx, id, { status: 'confirmed', approverId: host, confirmedAt: ctx.clock.now(), replyBy: null });
    await tell(tx, deal, next, 'confirmed', actor.id);
    return next;
  };
  const decline = async (tx: Tx, actor: User, id: Uuid, reason?: string): Promise<Visit> => {
    const { deal } = await answering(tx, actor, id, 'requested', 'suggested');
    const next = await set(tx, id, { status: 'declined', declineReason: withoutContacts(reason), replyBy: null });
    await tell(tx, deal, next, 'declined', actor.id);
    return next;
  };
  const suggest = async (tx: Tx, actor: User, id: Uuid, starts: Date[]): Promise<Visit> => {
    const { visit, deal, host } = await answering(tx, actor, id, 'requested', 'suggested');
    await room.assertCanMove(deal, tx);
    if (visit.suggestionCount >= (await rulesNow()).max_suggestions) throw fail('STATE_CHANGED', { suggestions: 'used_up' });
    const slots = [...new Set(starts.map((s) => s.getTime()))].sort((a, b) => a - b).map((n) => new Date(n));
    for (const s of slots) await assertFree(tx, host, s, id);
    const next = await set(tx, id, { ...(await waiting(slots[0]!)), status: 'suggested', approverId: host, suggestedSlots: slots.map((s) => s.toISOString()), suggestionCount: visit.suggestionCount + 1 });
    await tell(tx, deal, next, 'suggested', actor.id);
    return next;
  };
  /** The host offered this time, so taking it settles the visit. */
  const acceptSuggestion = async (tx: Tx, actor: User, id: Uuid, start: Date): Promise<Visit> => {
    const { visit, deal, now } = await load(tx, id);
    await room.authorize(actor, 'deal.decide', deal, { tx });
    assertStatus(now, 'suggested');
    await room.assertCanMove(deal, tx);
    if (!((visit.suggestedSlots ?? []) as string[]).includes(start.toISOString())) throw invalidField('starts_at', 'not_suggested');
    const host = (await room.approver(deal, tx)).userId;
    await assertFree(tx, host, start, id);
    const next = await set(tx, id, { status: 'confirmed', approverId: host, startsAt: start, endsAt: await endOf(start), confirmedAt: ctx.clock.now(), replyBy: null });
    await tell(tx, deal, next, 'confirmed', actor.id);
    return next;
  };
  /** Back to a request, whoever asks. The exact place is hidden again until it is confirmed. */
  const reschedule = async (tx: Tx, actor: User, id: Uuid, start: Date): Promise<Visit> => {
    const { visit, deal, now } = await load(tx, id);
    await eitherSide(tx, actor, deal);
    assertStatus(now, 'requested', 'suggested', 'confirmed');
    if (now === 'confirmed') assertBefore(visit);
    await room.assertCanMove(deal, tx);
    const host = (await room.approver(deal, tx)).userId;
    await assertFree(tx, host, start, id);
    const next = await set(tx, id, { ...(await waiting(start)), status: 'requested', approverId: host, startsAt: start, endsAt: await endOf(start), suggestedSlots: null });
    await tell(tx, deal, next, 'rescheduled', actor.id);
    return next;
  };
  const cancel = async (tx: Tx, actor: User, id: Uuid): Promise<Visit> => {
    const { visit, deal, now } = await load(tx, id);
    await eitherSide(tx, actor, deal);
    assertStatus(now, 'requested', 'suggested', 'confirmed');
    if (now === 'confirmed') assertBefore(visit);
    const next = await set(tx, id, { status: 'cancelled', replyBy: null });
    await tell(tx, deal, next, 'cancelled', actor.id);
    return next;
  };
  /** Each side can only say that the other one didn't come. */
  const noShow = async (tx: Tx, actor: User, id: Uuid): Promise<Visit> => {
    const { visit, deal, now } = await load(tx, id);
    await room.authorize(actor, 'deal.take_part', deal, { tx });
    assertStatus(now, 'confirmed');
    if (ctx.clock.now() < visit.startsAt) throw fail('STATE_CHANGED', { inspection: 'not_started' });
    const missedBy = actor.role === 'renter' ? 'host' : 'renter';
    const next = await set(tx, id, { status: 'no_show', noShowBy: missedBy });
    await room.addMessage(tx, deal, { kind: 'inspection', senderId: actor.id, payload: { event: 'no_show', inspection_id: id, missed_by: missedBy, starts_at: visit.startsAt.toISOString() } });
    await ctx.emit(tx, { type: 'inspection.no_show', ...(await about(tx, deal, next)), payload: { ...facts(next), missed_by: missedBy } });
    ctx.telemetry.inspections.inc({ event: 'no_show' });
    return next;
  };

  // ── When a deal ends ────────────────────────────────────────
  const closeAll = async (tx: Tx, deal: Deal) => {
    for (const x of await q(tx).select().from(v).where(and(eq(v.dealId, deal.id), inArray(v.status, OPEN_VISIT))).for('update')) {
      // One that is already over happened, so it is kept.
      if (x.status === 'confirmed' && ctx.clock.now() >= x.endsAt) await complete(tx, deal, x);
      else await tell(tx, deal, await set(tx, x.id, { status: 'cancelled', replyBy: null }), 'cancelled');
    }
  };

  // ── Jobs ────────────────────────────────────────────────────
  const each = async (ids: { id: Uuid }[], work: (tx: Tx, x: { visit: Visit; deal: Deal; now: VisitStatus }) => Promise<void>) => { for (const { id } of ids) await ctx.db.tx(async (tx) => work(tx, await load(tx, id))); };
  const ids = (where: ReturnType<typeof and>) => ctx.db.primary.select({ id: v.id }).from(v).where(where).orderBy(asc(v.startsAt)).limit(500);
  const lapseDue = async () => each(await ids(and(inArray(v.status, ['requested', 'suggested']), lte(v.replyBy, ctx.clock.now()))), async (tx, { visit, deal, now }) => { if (now === 'lapsed') await lapse(tx, deal, visit); });
  const completeDue = async () => {
    const { complete_after_minutes: wait } = await rulesNow();
    await each(await ids(and(eq(v.status, 'confirmed'), lte(v.endsAt, addMinutes(ctx.clock.now(), -wait)))), async (tx, { visit, deal, now }) => { if (visit.status === 'confirmed' && now === 'completed') await complete(tx, deal, visit); });
  };
  /** Only says when. Whoever sends it asks InspectionPort.forViewer for the place at that moment. */
  const remind = async () => {
    for (const [when, hours, column] of [['two_hours', 2, 'soonReminderAt'], ['day_before', 24, 'dayReminderAt']] as const) {
      const now = ctx.clock.now();
      const due = and(eq(v.status, 'confirmed'), isNull(v[column]), lte(v.startsAt, addHours(now, hours)), sql`${v.startsAt} > ${now.toISOString()}::timestamptz`, lte(v.confirmedAt, sql`${v.startsAt} - make_interval(hours => ${hours})`));
      await each(await ids(due), async (tx, { visit, deal }) => {
        if (visit.status !== 'confirmed' || visit[column] || visit.startsAt > addHours(now, hours)) return;
        const next = await set(tx, visit.id, { [column]: now });
        // Too late to say "tomorrow" when the two-hour one is already due.
        if (when === 'day_before' && visit.startsAt <= addHours(now, 2)) return;
        await ctx.emit(tx, { type: 'inspection.reminder', ...(await about(tx, deal, next)), payload: { ...facts(next), when } });
      });
    }
  };

  // ── Reading ─────────────────────────────────────────────────
  const slots = async (actor: User, listingId: Uuid, from?: string, to?: string): Promise<Date[]> => {
    const now = ctx.clock.now();
    await ctx.authorize(actor, 'inquiry.start', { context: { accountStatus: 'active' }, entity: { type: 'listing', id: listingId } });
    const first = from ?? lagosDate(now);
    const last = to ?? lagosDate(lagosDayAt(first, 6));
    if (last < first) throw invalidField('to', 'before_from');
    if (last > lagosDate(lagosDayAt(first, 30))) throw invalidField('to', 'more_than_31_days');
    const [mine] = await ctx.db.primary.select().from(d).where(and(eq(d.listingId, listingId), eq(d.renterId, actor.id), notInArray(d.status, [...TERMINAL])));
    if (!mine && !(await ctx.ports.listings.isVisibleTo(actor, listingId, now))) throw fail('NOT_FOUND');
    const host = mine ? (await room.approver(mine)).userId : ((await room.activeMandate(listingId))?.agentId ?? (await ctx.ports.listings.getForDeal(listingId))?.ownerId);
    return host ? slotsBetween(first > lagosDate(now) ? first : lagosDate(now), last, await calendar(host)) : [];
  };
  const freeTimes = async (actor: User, near?: Date) => { const c = await calendar(actor.id); return nearestSlots(near && near > c.now ? near : c.now, c); };
  /** Asked again for each visit, so an agent whose mandate has ended sees none of them. */
  const stillMine = async (rows: { visit: Visit; deal: Deal; priority: boolean }[], actor: User) =>
    (await Promise.all(rows.map(async (r) => ((await room.approver(r.deal)).userId === actor.id && !TERMINAL.has(r.deal.status as DealStatus) ? [r] : [])))).flat();
  const agenda = async (actor: User, date: string) => {
    const p = schema.dealParticipants;
    const query = (where: ReturnType<typeof and>) => ctx.db.primary.select({ visit: v, deal: d, priority: p.priority }).from(v).innerJoin(d, eq(d.id, v.dealId)).innerJoin(p, and(eq(p.dealId, d.id), eq(p.role, 'renter'))).where(and(eq(v.approverId, actor.id), where));
    const [day, asked] = await Promise.all([
      query(and(inArray(v.status, ['confirmed', 'completed', 'no_show']), gte(v.startsAt, lagosDayAt(date)), lt(v.startsAt, lagosDayAt(date, 1)))).orderBy(asc(v.startsAt)).limit(100),
      query(eq(v.status, 'requested')).orderBy(sql`${p.priority} DESC`, asc(v.replyBy), asc(v.id)).limit(100),
    ]);
    const unanswered = (await Promise.all(asked.map(async (r) => ((await status.visit(r.visit)) === 'requested' ? [r] : [])))).flat();
    return { visits: await stillMine(day, actor), requests: await stillMine(unanswered, actor) };
  };
  const get = async (actor: User, id: Uuid) => {
    const [visit] = await ctx.db.primary.select().from(v).where(eq(v.id, id));
    if (!visit) throw fail('NOT_FOUND');
    const deal = await room.get(visit.dealId);
    await room.authorize(actor, 'deal.view', deal, { open: !TERMINAL.has(deal.status as DealStatus) });
    return { visit, deal };
  };
  return { place, request, confirm, decline, suggest, acceptSuggestion, reschedule, cancel, noShow, closeAll, lapseDue, completeDue, remind, slots, freeTimes, agenda, get };
};
export type Inspections = ReturnType<typeof createInspections>;

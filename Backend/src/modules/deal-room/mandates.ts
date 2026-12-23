import { and, asc, desc, eq, inArray, isNull, lt, lte, ne, notInArray, sql } from 'drizzle-orm';
import type { Actor, ListingForDeal, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { patchDeal } from '../../domain/deal/transition-deal.js';
import { TERMINAL } from '../../domain/deal/states.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField, isUniqueViolation } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { afterCursor, decodeCursor } from '../../platform/http/pagination.js';
import { minBps } from '../../platform/money/index.js';
import { addDays, addHours, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import { system, type Mandate, type Room, type User } from './room.js';
import { withoutContacts } from './text.js';

const { mandateApplications: a, mandates: m, deals: d, dealParticipants: p, inspections: v } = schema;
export type Application = typeof a.$inferSelect;
export const APPLICATION_STATUSES = ['applied', 'shortlisted', 'offered', 'accepted', 'declined', 'lapsed', 'withdrawn', 'not_chosen'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];
export type EditScope = 'photos' | 'description' | 'features';
export interface OfferTerms { starts_on: string; ends_on: string; commission_bps: number; commission_payer: 'renter' | 'landlord'; edit_scope: EditScope[] }
const WAITING = ['applied', 'shortlisted', 'offered'];
/** Statuses in which a home can still get an agent. */
const SHOWABLE = ['in_review', 'live', 'paused', 'on_hold', 'unavailable'];

const addMonths = (date: string, n: number): string => {
  const [y, mo, day] = date.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, mo - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, mo - 1 + n, Math.min(day, last))).toISOString().slice(0, 10);
};

/** How a home gets an agent, and how it loses one. */
export const createMandates = (ctx: AppContext, room: Room) => {
  /** One mandate decision on a home at a time. Always the first lock taken. */
  const lockHome = (tx: Tx, listingId: Uuid) => q(tx).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mandate:${listingId}`}, 0))`);
  const own = async (actor: User, listingId: Uuid, tx?: Tx): Promise<ListingForDeal> => {
    const listing = await ctx.ports.listings.getForDeal(listingId, tx);
    await ctx.authorize(actor, 'mandate.manage', { resource: { ownerId: listing?.ownerId ?? null }, context: { accountStatus: 'active' }, entity: { type: 'listing', id: listingId }, ...(tx ? { tx } : {}) });
    return listing!;
  };
  const respond = (actor: User, id: Uuid, tx?: Tx) => ctx.authorize(actor, 'mandate.respond', { context: { accountStatus: 'active' }, entity: { type: 'mandate_application', id }, ...(tx ? { tx } : {}) });
  /** E8: asked again each time and never stored. Mandates already running are not affected. */
  const assertVerified = async (agentId: Uuid) => { if (!(await ctx.ports.verification.isVerifiedAgent(agentId, ctx.clock.now()))) throw fail('ROLE_NOT_ALLOWED', { needs: 'verified_agent' }); };
  const assertNoAgent = async (tx: Tx, listingId: Uuid) => {
    await expireOn(tx, listingId);
    if (await room.activeMandate(listingId, tx)) throw fail('STATE_CHANGED', { mandate: 'active' });
  };
  const count = (event: string) => ctx.telemetry.mandates.inc({ event });
  const setStatus = async (tx: Tx, id: Uuid, status: ApplicationStatus, more: Partial<Application> = {}): Promise<Application> =>
    (await q(tx).update(a).set({ ...more, status }).where(eq(a.id, id)).returning())[0]!;
  const record = (tx: Tx, actor: Actor, app: Application, before: string | null, reason?: string | null) =>
    ctx.audit(tx, { actor, action: `mandate_application.${app.status}`, entity: { type: 'mandate_application', id: app.id }, before: before === null ? null : { status: before }, after: { status: app.status, listing_id: app.listingId, terms: app.offerTerms }, ...(reason ? { reason } : {}) });

  /** Locks the home, then the application, and reads it again. */
  const open = async (tx: Tx, id: Uuid): Promise<Application> => {
    const [first] = await q(tx).select({ listingId: a.listingId }).from(a).where(eq(a.id, id));
    if (!first) throw fail('NOT_FOUND');
    await lockHome(tx, first.listingId);
    return (await q(tx).select().from(a).where(eq(a.id, id)).for('update'))[0]!;
  };
  const mine = async (tx: Tx, actor: User, id: Uuid): Promise<Application> => {
    await respond(actor, id, tx);
    const app = await open(tx, id);
    if (app.agentId !== actor.id) throw fail('NOT_FOUND');
    return app;
  };

  // ── Applying ────────────────────────────────────────────────
  const apply = async (tx: Tx, actor: User, listingId: Uuid, pitch: string): Promise<Application> => {
    await respond(actor, listingId, tx);
    await lockHome(tx, listingId);
    const listing = await ctx.ports.listings.getForDeal(listingId, tx);
    if (!listing || !['in_review', 'live'].includes(listing.status) || listing.showingMode !== 'agent') throw fail('NOT_FOUND');
    if (listing.ownerId === actor.id) throw fail('ROLE_NOT_ALLOWED');
    await assertVerified(actor.id);
    await assertNoAgent(tx, listingId);
    const [app] = await q(tx).insert(a).values({ id: newId(), listingId, agentId: actor.id, pitch: withoutContacts(pitch)!, status: 'applied', createdAt: ctx.clock.now() }).onConflictDoNothing().returning();
    if (!app) throw fail('STATE_CHANGED', { application: 'exists' }); // one for each agent and home, whatever became of it
    await record(tx, actor, app, null);
    await ctx.emit(tx, { type: 'mandate.applied', aggregate: 'listing', aggregateId: listingId, audience: [listing.ownerId], payload: { listing_id: listingId, application_id: app.id, agent_id: actor.id } });
    count('applied');
    return app;
  };
  const shortlist = async (tx: Tx, actor: User, id: Uuid): Promise<Application> => {
    const app = await open(tx, id);
    await own(actor, app.listingId, tx);
    if (app.status !== 'applied') throw fail('STATE_CHANGED', { current_state: app.status });
    const next = await setStatus(tx, id, 'shortlisted');
    await record(tx, actor, next, app.status);
    await ctx.emit(tx, { type: 'mandate.shortlisted', aggregate: 'listing', aggregateId: app.listingId, audience: [app.agentId], payload: { listing_id: app.listingId, application_id: id } });
    return next;
  };

  // ── Offering ────────────────────────────────────────────────
  /** Commission comes from config, never from the request. It is written down now, so a later change doesn't alter the offer. */
  const terms = async (o: { ends_on?: string | undefined; edit_scope: EditScope[] }): Promise<OfferTerms> => {
    const now = ctx.clock.now();
    const get: typeof ctx.config.getConfig = (key, at) => ctx.config.getConfig(key, at);
    const [months, most, rate, payer, cap] = await Promise.all([get('mandate.default_months', now), get('mandate.max_months', now), get('fees.agent_commission_bps', now), get('fees.agent_commission_payer', now), get('fees.commission_cap_bps', now)]);
    const starts = room.today();
    const ends = o.ends_on ?? addMonths(starts, months);
    if (ends <= starts) throw invalidField('ends_on', 'must_be_after_today');
    if (ends > addMonths(starts, most)) throw invalidField('ends_on', 'too_far_ahead');
    return { starts_on: starts, ends_on: ends, commission_bps: cap === null ? rate : minBps(rate, cap), commission_payer: payer, edit_scope: [...new Set(o.edit_scope)] };
  };
  const offer = async (tx: Tx, actor: User, listing: ListingForDeal, app: Application, o: { ends_on?: string | undefined; edit_scope: EditScope[] }): Promise<Application> => {
    if (!SHOWABLE.includes(listing.status)) throw fail('STATE_CHANGED', { current_state: listing.status });
    await assertNoAgent(tx, listing.id);
    const now = ctx.clock.now();
    const expires = addHours(now, await ctx.config.getConfig('mandate.offer_hours', now));
    const next = await setStatus(tx, app.id, 'offered', { offerTerms: await terms(o), offerExpiresAt: expires, declineReason: null });
    await record(tx, actor, next, app.status);
    await ctx.emit(tx, { type: 'mandate.offered', aggregate: 'listing', aggregateId: listing.id, audience: [listing.ownerId, app.agentId], payload: { listing_id: listing.id, application_id: app.id, agent_id: app.agentId, expires_at: expires.toISOString() } });
    count('offered');
    return next;
  };
  const appoint = async (tx: Tx, actor: User, id: Uuid, o: { ends_on?: string | undefined; edit_scope: EditScope[] }): Promise<Application> => {
    const app = await open(tx, id);
    const listing = await own(actor, app.listingId, tx);
    if (app.status !== 'applied' && app.status !== 'shortlisted') throw fail('STATE_CHANGED', { current_state: app.status });
    return offer(tx, actor, listing, app, o);
  };
  /** An offer to an agent who needn't have applied. It may repeat one that lapsed or was turned down. */
  const invite = async (tx: Tx, actor: User, listingId: Uuid, o: { agent_id: Uuid; ends_on?: string | undefined; edit_scope: EditScope[] }): Promise<Application> => {
    const listing = await own(actor, listingId, tx);
    await lockHome(tx, listingId);
    const agent = await ctx.ports.identity.getUser(o.agent_id, tx);
    if (!agent?.roles.includes('agent') || agent.status !== 'active' || agent.id === actor.id) throw invalidField('agent_id', 'not_an_agent');
    if (!(await ctx.ports.verification.isVerifiedAgent(agent.id, ctx.clock.now()))) throw invalidField('agent_id', 'not_verified');
    await q(tx).insert(a).values({ id: newId(), listingId, agentId: agent.id, pitch: '', status: 'applied', createdAt: ctx.clock.now() }).onConflictDoNothing();
    const [app] = await q(tx).select().from(a).where(and(eq(a.listingId, listingId), eq(a.agentId, agent.id))).for('update');
    if (app!.status === 'offered' && ctx.clock.now() < (await ctx.windows.effectiveDeadline(app!.offerExpiresAt!, { tx }))) throw fail('STATE_CHANGED', { current_state: 'offered' });
    return offer(tx, actor, listing, app!, o);
  };

  // ── Answering ───────────────────────────────────────────────
  const answered = async (tx: Tx, app: Application, landlordId: Uuid, answer: 'accepted' | 'declined' | 'withdrawn' | 'lapsed') => {
    await ctx.emit(tx, { type: 'mandate.answered', aggregate: 'listing', aggregateId: app.listingId, audience: [landlordId, app.agentId], payload: { listing_id: app.listingId, application_id: app.id, agent_id: app.agentId, answer } });
    count(answer);
  };
  const ownerOf = async (listingId: Uuid): Promise<Uuid> => { const [l] = await ctx.ports.listings.summaries([listingId]); if (!l) throw fail('NOT_FOUND'); return l.ownerId; };
  /** Says only that the place is filled, never who has it. */
  const tellOthers = async (tx: Tx, actor: Actor, listingId: Uuid, except?: Uuid) => {
    const others = await q(tx).select().from(a).where(and(eq(a.listingId, listingId), inArray(a.status, WAITING), except ? ne(a.id, except) : undefined)).for('update');
    for (const o of others) {
      const next = await setStatus(tx, o.id, 'not_chosen');
      await record(tx, actor, next, o.status);
      await ctx.emit(tx, { type: 'mandate.not_chosen', aggregate: 'listing', aggregateId: listingId, audience: [o.agentId], payload: { listing_id: listingId, application_id: o.id } });
    }
  };
  const assertOffered = async (tx: Tx, app: Application) => {
    if (app.status === 'lapsed') throw fail('MANDATE_OFFER_LAPSED');
    if (app.status !== 'offered') throw fail('STATE_CHANGED', { current_state: app.status });
    if (ctx.clock.now() >= (await ctx.windows.effectiveDeadline(app.offerExpiresAt!, { tx }))) throw fail('MANDATE_OFFER_LAPSED');
  };
  const accept = async (tx: Tx, actor: User, id: Uuid): Promise<{ application: Application; mandate: Mandate; live: boolean }> => {
    const app = await mine(tx, actor, id);
    if (app.status === 'not_chosen') throw fail('STATE_CHANGED', { current_state: app.status });
    await assertOffered(tx, app);
    await assertVerified(actor.id);
    await assertNoAgent(tx, app.listingId);
    const listing = await ctx.ports.listings.lockForMandate(app.listingId, actor.id, tx);
    if (!SHOWABLE.includes(listing.status)) throw fail('STATE_CHANGED', { listing: listing.status });
    const t = app.offerTerms as OfferTerms;
    const [mandate] = await q(tx).insert(m).values({
      id: newId(), listingId: listing.id, agentId: actor.id, landlordId: listing.ownerId, type: 'non_exclusive', status: 'active', startsOn: room.today(), endsOn: t.ends_on,
      commissionBps: t.commission_bps, commissionPayer: t.commission_payer, editScope: t.edit_scope, createdAt: ctx.clock.now(),
    }).returning().catch((e: unknown) => { throw isUniqueViolation(e, 'one_active_mandate') ? fail('STATE_CHANGED', { mandate: 'active' }, e) : e; });
    const application = await setStatus(tx, id, 'accepted');
    await record(tx, actor, application, app.status);
    await ctx.audit(tx, { actor, action: 'mandate.started', entity: { type: 'mandate', id: mandate!.id }, after: { listing_id: listing.id, agent_id: actor.id, ends_on: mandate!.endsOn, commission_bps: t.commission_bps, commission_payer: t.commission_payer, edit_scope: t.edit_scope } });
    await tellOthers(tx, actor, listing.id, id);
    await ctx.ports.listings.setShowingMode(listing.id, 'agent', actor, tx);
    await ctx.ports.listings.mandateChanged(listing.id, tx);
    const live = await ctx.ports.listings.goLiveIfApproved(listing.id, tx);
    await answered(tx, application, listing.ownerId, 'accepted');
    await ctx.emit(tx, { type: 'mandate.started', aggregate: 'mandate', aggregateId: mandate!.id, audience: [listing.ownerId, actor.id], payload: { mandate_id: mandate!.id, listing_id: listing.id, agent_id: actor.id, landlord_id: listing.ownerId, starts_on: mandate!.startsOn, ends_on: mandate!.endsOn } });
    return { application, mandate: mandate!, live };
  };
  const decline = async (tx: Tx, actor: User, id: Uuid, reason?: string): Promise<Application> => {
    const app = await mine(tx, actor, id);
    await assertOffered(tx, app);
    const next = await setStatus(tx, id, 'declined', { declineReason: withoutContacts(reason) });
    await record(tx, actor, next, app.status, next.declineReason);
    await answered(tx, next, await ownerOf(app.listingId), 'declined');
    return next;
  };
  const withdraw = async (tx: Tx, actor: User, id: Uuid): Promise<Application> => {
    const app = await mine(tx, actor, id);
    if (app.status !== 'applied' && app.status !== 'shortlisted') throw fail('STATE_CHANGED', { current_state: app.status });
    const next = await setStatus(tx, id, 'withdrawn');
    await record(tx, actor, next, app.status);
    await answered(tx, next, await ownerOf(app.listingId), 'withdrawn');
    return next;
  };
  /** The landlord shows the home themselves. */
  const letMyself = async (tx: Tx, actor: User, listingId: Uuid): Promise<{ id: Uuid; live: boolean }> => {
    await own(actor, listingId, tx);
    await lockHome(tx, listingId);
    await assertNoAgent(tx, listingId);
    const listing = await ctx.ports.listings.lockForMandate(listingId, null, tx);
    if (!SHOWABLE.includes(listing.status)) throw fail('STATE_CHANGED', { current_state: listing.status });
    await tellOthers(tx, actor, listingId);
    await ctx.ports.listings.setShowingMode(listingId, 'direct', actor, tx);
    await ctx.ports.listings.goLiveIfApproved(listingId, tx);
    count('let_myself');
    return { id: listingId, live: (await ctx.ports.listings.getForDeal(listingId, tx))!.status === 'live' };
  };

  // ── Running and ending ──────────────────────────────────────
  const openMandate = async (tx: Tx, actor: User, id: Uuid): Promise<Mandate> => {
    const [first] = await q(tx).select().from(m).where(eq(m.id, id));
    await ctx.authorize(actor, 'mandate.manage', { resource: { ownerId: first?.landlordId ?? null }, context: { accountStatus: 'active' }, entity: { type: 'mandate', id }, tx });
    await lockHome(tx, first!.listingId);
    const [row] = await q(tx).select().from(m).where(eq(m.id, id)).for('update');
    if (!room.inForce(row!)) throw fail('STATE_CHANGED', { current_state: row!.status === 'active' ? 'expired' : row!.status });
    return row!;
  };
  const extend = async (tx: Tx, actor: User, id: Uuid, endsOn: string): Promise<Mandate> => {
    const row = await openMandate(tx, actor, id);
    if (endsOn <= row.endsOn) throw invalidField('ends_on', 'must_be_later');
    if (endsOn > addMonths(room.today(), await ctx.config.getConfig('mandate.max_months', ctx.clock.now()))) throw invalidField('ends_on', 'too_far_ahead');
    const [next] = await q(tx).update(m).set({ endsOn, expiryNoticeAt: null }).where(eq(m.id, id)).returning();
    await ctx.audit(tx, { actor, action: 'mandate.extended', entity: { type: 'mandate', id }, before: { ends_on: row.endsOn }, after: { ends_on: endsOn } });
    await ctx.emit(tx, { type: 'mandate.extended', aggregate: 'mandate', aggregateId: id, audience: [row.landlordId, row.agentId], payload: { mandate_id: id, listing_id: row.listingId, ends_on: endsOn } });
    return next!;
  };

  /**
   * E7, FR-8.7: the agent leaves every deal at once, except those where they hosted a visit that finished before the end.
   * The caller holds the home's lock.
   */
  const finish = async (tx: Tx, row: Mandate, o: { status: 'ended' | 'expired'; at: Date; actor: Actor; reason: string | null }): Promise<Mandate> => {
    const [next] = await q(tx).update(m).set({ status: o.status, endedAt: o.at, endReason: o.reason ?? o.status }).where(eq(m.id, row.id)).returning();
    const involved = await q(tx).select({ id: d.id }).from(d).innerJoin(p, and(eq(p.dealId, d.id), eq(p.userId, row.agentId), eq(p.role, 'agent'), isNull(p.accessEndedAt))).where(eq(d.mandateId, row.id)).orderBy(d.id);
    let kept = 0;
    for (const { id } of involved) {
      const deal = await room.lock(tx, id);
      if (await room.hosted(id, row.agentId, o.at, tx)) { kept++; continue; }
      await q(tx).update(p).set({ accessEndedAt: ctx.clock.now() }).where(and(eq(p.dealId, id), eq(p.userId, row.agentId)));
      if (TERMINAL.has(deal.status as never)) continue;
      // Once terms are agreed they name the agent, and what happens to that money is not decided here.
      if (deal.agreedTermsVersion === null) await patchDeal(tx, id, { agentId: null });
      await q(tx).update(v).set({ approverId: deal.landlordId }).where(and(eq(v.dealId, id), eq(v.approverId, row.agentId), inArray(v.status, ['requested', 'suggested', 'confirmed'])));
      await room.addMessage(tx, { ...deal, agentId: null }, { kind: 'system', payload: { event: 'agent_left' } });
    }
    await ctx.ports.listings.mandateChanged(row.listingId, tx);
    await ctx.audit(tx, { actor: o.actor, action: `mandate.${o.status}`, entity: { type: 'mandate', id: row.id }, before: { status: row.status }, after: { status: o.status, deals_kept: kept, deals_left: involved.length - kept }, ...(o.reason ? { reason: o.reason } : {}) });
    await ctx.emit(tx, { type: 'mandate.ended', aggregate: 'mandate', aggregateId: row.id, audience: [row.landlordId, row.agentId], payload: { mandate_id: row.id, listing_id: row.listingId, agent_id: row.agentId, landlord_id: row.landlordId, ended_on: lagosDate(addDays(o.at, 0)), reason: o.status === 'expired' ? 'expired' : 'landlord' } });
    count(o.status);
    return next!;
  };
  const end = async (tx: Tx, actor: User, id: Uuid, reason?: string): Promise<Mandate> =>
    finish(tx, await openMandate(tx, actor, id), { status: 'ended', at: ctx.clock.now(), actor, reason: withoutContacts(reason) });
  /** Midnight after the last day, whenever the job gets to it. */
  const expire = (tx: Tx, row: Mandate) => finish(tx, row, { status: 'expired', at: lagosDayAt(row.endsOn, 1), actor: system('mandates.expire'), reason: null });
  /** A new mandate needn't wait for the nightly job to clear the old one. */
  const expireOn = async (tx: Tx, listingId: Uuid) => {
    const [row] = await q(tx).select().from(m).where(and(eq(m.listingId, listingId), eq(m.status, 'active'), sql`${m.endsOn} < ${room.today()}::date`)).for('update');
    if (row) await expire(tx, row);
  };

  // ── Jobs ────────────────────────────────────────────────────
  const lapseOffers = async () => {
    const due = await ctx.db.primary.select({ id: a.id }).from(a).where(and(eq(a.status, 'offered'), lte(a.offerExpiresAt, ctx.clock.now()))).orderBy(a.offerExpiresAt).limit(500);
    for (const { id } of due) await ctx.db.tx(async (tx) => {
      const app = await open(tx, id);
      if (app.status !== 'offered' || ctx.clock.now() < (await ctx.windows.effectiveDeadline(app.offerExpiresAt!, { tx }))) return;
      const next = await setStatus(tx, id, 'lapsed');
      await record(tx, system('mandates.offer_lapse'), next, app.status);
      await answered(tx, next, await ownerOf(app.listingId), 'lapsed');
    });
  };
  const expireMandates = async () => {
    const over = await ctx.db.primary.select({ id: m.listingId }).from(m).where(and(eq(m.status, 'active'), lt(m.endsOn, room.today()))).limit(1_000);
    for (const { id } of over) await ctx.db.tx(async (tx) => { await lockHome(tx, id); await expireOn(tx, id); });
    const now = ctx.clock.now();
    const soon = lagosDate(addDays(now, await ctx.config.getConfig('mandate.expiry_notice_days', now)));
    const ending = await ctx.db.primary.select({ id: m.id }).from(m).where(and(room.inForceSql(), lte(m.endsOn, soon), isNull(m.expiryNoticeAt))).limit(1_000);
    for (const { id } of ending) await ctx.db.tx(async (tx) => {
      const [row] = await q(tx).update(m).set({ expiryNoticeAt: now }).where(and(eq(m.id, id), eq(m.status, 'active'), isNull(m.expiryNoticeAt))).returning();
      if (row) await ctx.emit(tx, { type: 'mandate.expiring', aggregate: 'mandate', aggregateId: id, audience: [row.landlordId, row.agentId], payload: { mandate_id: id, listing_id: row.listingId, ends_on: row.endsOn } });
    });
  };

  // ── Reading ─────────────────────────────────────────────────
  const openHomes = async (actor: User, i: { limit: number; cursor?: string | undefined }) => {
    await respond(actor, actor.id);
    const after = decodeCursor('nearest', i.cursor);
    const [rank, at] = String(after?.value ?? '').split('|');
    if (after && (!/^[01]$/.test(rank!) || Number.isNaN(Date.parse(at ?? '')))) throw invalidField('cursor', 'invalid');
    const homes = await ctx.ports.listings.seekingAgent({ areaIds: await ctx.ports.identity.agentAreas(actor.id), exceptOwner: actor.id, limit: i.limit + 1, after: after ? { inArea: rank === '1', createdAt: new Date(at!), id: after.id } : null });
    const ids = homes.map((h) => h.id);
    const apps = ids.length === 0 ? [] : await ctx.db.primary.select({ listingId: a.listingId, agentId: a.agentId, status: a.status, invited: sql<boolean>`${a.pitch} = ''` }).from(a).where(and(inArray(a.listingId, ids), notInArray(a.status, ['withdrawn'])));
    return homes.map((h) => ({
      home: h, others: apps.filter((x) => x.listingId === h.id && x.agentId !== actor.id && !x.invited).length, mine: (apps.find((x) => x.listingId === h.id && x.agentId === actor.id)?.status ?? null) as ApplicationStatus | null,
    }));
  };
  const applications = async (actor: User, listingId: Uuid): Promise<Application[]> => {
    await own(actor, listingId);
    return ctx.db.primary.select().from(a).where(eq(a.listingId, listingId)).orderBy(sql`array_position(ARRAY['accepted', 'offered', 'shortlisted', 'applied'], ${a.status}) NULLS LAST`, asc(a.createdAt), asc(a.id)).limit(200);
  };
  const list = (actor: User, i: { limit: number; cursor?: string | undefined }): Promise<Mandate[]> =>
    ctx.db.primary.select().from(m).where(and(eq(actor.role === 'agent' ? m.agentId : m.landlordId, actor.id), afterCursor(decodeCursor('ends_on', i.cursor), m.endsOn, m.id, 'desc'))).orderBy(desc(m.endsOn), desc(m.id)).limit(i.limit + 1);
  const ownApplications = (actor: User): Promise<Application[]> =>
    actor.role !== 'agent' ? Promise.resolve([]) : ctx.db.primary.select().from(a).where(and(eq(a.agentId, actor.id), ne(a.status, 'accepted'))).orderBy(desc(a.createdAt), desc(a.id)).limit(50);
  const effectiveStatus = async (app: Application): Promise<ApplicationStatus> =>
    (app.status === 'offered' && ctx.clock.now() >= (await ctx.windows.effectiveDeadline(app.offerExpiresAt!)) ? 'lapsed' : app.status) as ApplicationStatus;

  const activeListingIds = async (agentId: Uuid): Promise<Uuid[]> => (await ctx.db.primary.select({ id: m.listingId }).from(m).where(and(eq(m.agentId, agentId), room.inForceSql()))).map((r) => r.id);
  /** Taken by a new deal, so a mandate can't end while its agent is being added. */
  const holdHome = (tx: Tx, listingId: Uuid) => q(tx).execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`mandate:${listingId}`}, 0))`);
  return { apply, shortlist, appoint, invite, accept, decline, withdraw, letMyself, extend, end, lapseOffers, expireMandates, openHomes, applications, list, ownApplications, effectiveStatus, activeListingIds, holdHome };
};
export type Mandates = ReturnType<typeof createMandates>;

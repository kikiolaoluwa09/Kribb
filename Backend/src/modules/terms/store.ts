import { and, desc, eq, isNotNull, lt, max } from 'drizzle-orm';
import type { Actor, DealView, Kobo, Role, TermsView, Tx, Uuid } from '../../contracts/index.js';
import type { EventPayload } from '../../contracts/events.js';
import type { AppContext } from '../../context.js';
import type { Action } from '../../policies/matrix.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { addMs, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import { totalsOf } from './fee-engine.js';
import { priceNow, readLines } from './snapshot.js';

const { termsVersions: v } = schema;
export type Version = typeof v.$inferSelect;
export type User = Extract<Actor, { type: 'user' }>;
export type Status = 'pending_landlord' | 'approved' | 'agreed' | 'superseded' | 'declined';
export type By = 'system' | 'landlord' | 'renter';
export type Change = EventPayload<'terms.changed'>['change'];
export interface Price { annualRent: Kobo; cautionDeposit: Kobo; moveInOn: string }

export const toView = (r: Version): TermsView => {
  const lines = readLines(r.lines);
  return {
    dealId: r.dealId, version: r.version, status: r.status, lines, ...totalsOf(lines), configSnapshot: r.configSnapshot, agreementDocKey: r.agreementDocKey,
    proposedBy: r.proposedBy as By, tenancyStart: r.tenancyStart, tenancyEnd: r.tenancyEnd, landlordApprovedAt: r.landlordApprovedAt, renterAgreedAt: r.renterAgreedAt,
  };
};
/** The last day of a year that starts on `start` (G-99). */
export const yearFrom = (start: string): string => {
  const [year, rest] = [Number(start.slice(0, 4)) + 1, start.slice(4)];
  // From 29 February the year ends on 28 February.
  return rest === '-02-29' ? `${year}-02-28` : lagosDate(addMs(lagosDayAt(`${year}${rest}`), -1));
};

/** The rows, and who may touch them. What the changes mean is in service.ts. */
export const createStore = (ctx: AppContext) => {
  const find = async (dealId: Uuid, version: number, tx?: Tx): Promise<Version | null> =>
    (await ctx.db.on(tx).select().from(v).where(and(eq(v.dealId, dealId), eq(v.version, version))))[0] ?? null;
  const get = async (dealId: Uuid, version: number, tx?: Tx): Promise<Version> => { const row = await find(dealId, version, tx); if (!row) throw fail('NOT_FOUND'); return row; };
  /** Waiting for the landlord: the first terms, or something the renter proposed. */
  const pending = async (dealId: Uuid, tx?: Tx): Promise<Version | null> =>
    (await ctx.db.on(tx).select().from(v).where(and(eq(v.dealId, dealId), eq(v.status, 'pending_landlord'))))[0] ?? null;
  /** G-10: where a renter who declines `version` goes back to. */
  const approvedBefore = async (dealId: Uuid, version: number, tx: Tx): Promise<Version | null> =>
    (await q(tx).select().from(v).where(and(eq(v.dealId, dealId), lt(v.version, version), eq(v.status, 'superseded'), isNotNull(v.landlordApprovedAt))).orderBy(desc(v.version)).limit(1))[0] ?? null;
  const latestBy = async (dealId: Uuid, by: By, tx: Tx): Promise<Version | null> =>
    (await q(tx).select().from(v).where(and(eq(v.dealId, dealId), eq(v.proposedBy, by))).orderBy(desc(v.version)).limit(1))[0] ?? null;

  const audit = (tx: Tx, actor: Actor, action: string, r: Pick<Version, 'dealId' | 'version'>, before: Status | null, after: Status, more: object = {}) => {
    ctx.telemetry.terms.inc({ event: action });
    return ctx.audit(tx, { actor, action: `terms.${action}`, entity: { type: 'deal', id: r.dealId }, before: before && { status: before }, after: { status: after, version: r.version, ...more }, evidence: { terms_version: r.version } });
  };
  /** The only way a stored version changes. The database refuses anything but these fields. */
  const mark = async (tx: Tx, actor: Actor, row: Version, status: Status, action: string, dates: { landlordApprovedAt?: Date; renterAgreedAt?: Date } = {}): Promise<Version> => {
    const [next] = await q(tx).update(v).set({ status, ...dates }).where(and(eq(v.dealId, row.dealId), eq(v.version, row.version))).returning();
    await audit(tx, actor, action, row, row.status as Status, status);
    return next!;
  };
  const supersede = async (tx: Tx, actor: Actor, rows: (Version | null)[]) => {
    for (const r of rows) if (r && ['pending_landlord', 'approved', 'agreed'].includes(r.status)) await mark(tx, actor, r, 'superseded', 'superseded');
  };

  const audience = async (dealId: Uuid, tx: Tx): Promise<Uuid[]> => (await ctx.ports.deals.parties(dealId, tx)).map((x) => x.userId);
  const changed = async (tx: Tx, dealId: Uuid, version: number, change: Change) => {
    await ctx.emit(tx, { type: 'terms.changed', aggregate: 'deal', aggregateId: dealId, dealId, audience: await audience(dealId, tx), payload: { deal_id: dealId, version, change } });
    await ctx.ports.deals.systemMessage(dealId, 'system', { event: `terms_${change}`, version }, tx);
  };

  /** Freezes a price as the deal's next version. The caller holds the deal's lock. Its agreement is made from `terms.version_created`. */
  const write = async (tx: Tx, actor: Actor, deal: DealView, by: By, price: Price, approvedAt: Date | null = null): Promise<Version> => {
    const [last] = await q(tx).select({ version: max(v.version) }).from(v).where(eq(v.dealId, deal.id));
    const version = (last?.version ?? 0) + 1;
    const mandate = await ctx.ports.mandates.forDeal(deal.id, tx); // E7: asked each time, so an agent who has gone earns nothing
    const terms = await priceNow(ctx, { dealId: deal.id, version, landlordId: deal.landlordId, annualRent: price.annualRent, cautionDeposit: price.cautionDeposit, mandate }, tx);
    const status: Status = approvedAt ? 'approved' : 'pending_landlord';
    const [row] = await q(tx).insert(v).values({
      dealId: deal.id, version, status, proposedBy: by, lines: terms.lines, renterTotal: terms.renterTotal, landlordNet: terms.landlordNet, configSnapshot: terms.configSnapshot,
      tenancyStart: price.moveInOn, tenancyEnd: yearFrom(price.moveInOn), landlordApprovedAt: approvedAt, createdAt: ctx.clock.now(),
    }).returning();
    await audit(tx, actor, 'created', row!, null, status, { proposed_by: by, renter_total: terms.renterTotal, landlord_net: terms.landlordNet });
    await ctx.emit(tx, { type: 'terms.version_created', aggregate: 'deal', aggregateId: deal.id, dealId: deal.id, audience: await audience(deal.id, tx), payload: { deal_id: deal.id, version, proposed_by: by, renter_total: terms.renterTotal } });
    return row!;
  };

  /** Asks the policy layer. The deal room answers who is a live party and whose mandate still covers the deal. */
  const authorize = async (actor: User, action: Action, deal: DealView, o: { tx?: Tx; accountStatus?: string; open?: boolean } = {}): Promise<void> => {
    const [people, mandate] = [await ctx.ports.deals.parties(deal.id, o.tx), await ctx.ports.mandates.forDeal(deal.id, o.tx)];
    await ctx.authorize(actor, action, {
      resource: {
        ownerId: deal.landlordId, participants: people.map((x: { userId: Uuid; role: Role }) => ({ ...x, accessEndedAt: null })), open: o.open ?? true,
        mandate: mandate && { agentId: mandate.agentId, active: true, editScope: mandate.editScope, agencyOwnerId: null, teamSharing: false }, // G-70
      },
      context: { accountStatus: o.accountStatus ?? 'active' }, entity: { type: 'deal', id: deal.id }, ...(o.tx ? { tx: o.tx } : {}),
    });
  };
  return { find, get, pending, approvedBefore, latestBy, audit, mark, supersede, audience, changed, write, authorize };
};
export type Store = ReturnType<typeof createStore>;

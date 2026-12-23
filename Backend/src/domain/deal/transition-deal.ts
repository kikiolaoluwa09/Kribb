import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Actor, DealStatus, DealView, Ports, Tx, Uuid } from '../../contracts/index.js';
import type { Audit } from '../../platform/audit/index.js';
import type { Config } from '../../platform/config/index.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail, isUniqueViolation } from '../../platform/errors/index.js';
import type { Emit } from '../../platform/events/index.js';
import { references } from '../../platform/ids.js';
import type { SystemWindows } from '../../platform/system-windows.js';
import type { Telemetry } from '../../platform/telemetry/index.js';
import type { Clock } from '../../platform/time/index.js';
import { GUARDS, isMoveInDateReached, type DealFacts, type GuardInput, type TransitionContext } from './guards.js';
import { HELD, TERMINAL } from './states.js';
import { OPENING_EVENTS, transitionsFor, type By, type DealEvent, type Transition } from './transitions.js';

const { deals, dealParticipants } = schema;

export interface TransitionInput {
  /** For T1, the new deal's ID, made by the caller. */
  dealId: Uuid; event: DealEvent; actor: Actor; expectedVersion?: number; context?: TransitionContext;
}
export interface TransitionResult { dealId: Uuid; transition: Transition['id']; from: DealStatus | null; to: DealStatus; version: number }
export type TransitionDeal = (tx: Tx, input: TransitionInput) => Promise<TransitionResult>;

/** Money can only start moving because a named person decided it. Checked apart from the table, so a bad row can't undo it. */
const PEOPLE_ONLY: ReadonlySet<DealStatus> = new Set<DealStatus>(['RELEASE_APPROVED', 'REFUND_PENDING']);

const assertActor = (t: Transition, actor: Actor, deal: DealFacts): void => {
  const roles: readonly By[] = actor.type === 'user' ? [actor.role] : actor.type === 'staff' ? actor.roles : [actor.type];
  if (!roles.some((r) => t.by.includes(r))) {
    const accepting = t.id === 'T5' || t.id === 'T6';
    throw fail(accepting && actor.type === 'user' && actor.role === 'agent' ? 'ONLY_LANDLORD_ACCEPTS' : 'ROLE_NOT_ALLOWED');
  }
  if (actor.type === 'user' && actor.id !== { renter: deal.renterId, landlord: deal.landlordId, agent: deal.agentId }[actor.role]) throw fail('NOT_A_PARTY');
};

export interface EvaluateInput extends GuardInput { event: DealEvent; from: DealStatus | null; exceptionFrom?: DealStatus | null }

/** Picks the transition and runs its checks. Reads only; transitionDeal() does the writing. */
export const evaluate = async (g: EvaluateInput): Promise<{ transition: Transition; to: DealStatus }> => {
  const candidates = transitionsFor(g.from, g.event);
  if (candidates.length === 0) throw fail('STATE_CHANGED', { current_state: g.from });
  let refusal: unknown;
  for (const transition of candidates) {
    try {
      assertActor(transition, g.actor, g.deal);
      const to = transition.to === 'by_date' ? (isMoveInDateReached(g.deal.moveInOn, g.now) ? 'AWAITING_MOVE_IN_CONFIRMATION' : 'FUNDED')
        : transition.to === 'before_exception' ? g.exceptionFrom : transition.to;
      if (!to) throw fail('STATE_CHANGED', { current_state: g.from });
      if (PEOPLE_ONLY.has(to) && g.actor.type !== 'user' && g.actor.type !== 'staff') throw fail('ROLE_NOT_ALLOWED');
      for (const guard of transition.guards ?? []) await GUARDS[guard](g);
      return { transition, to };
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      refusal ??= e; // T13 and T14 share events, so the next row may fit
    }
  }
  throw refusal instanceof AppError && refusal.code === 'STATE_CHANGED'
    ? fail('STATE_CHANGED', { current_state: g.from, ...refusal.details }) : refusal;
};

export interface DealMachineDeps {
  ports: Ports; config: Config; clock: Clock; windows: SystemWindows; audit: Audit; emit: Emit; telemetry: Telemetry;
}

/** The only code that writes deals.status (test/unit/architecture.test.ts checks). Everything happens in the caller's transaction. */
export const createTransitionDeal = (d: DealMachineDeps): TransitionDeal => async (tx, input) => {
  const { dealId, event, actor, context = {} } = input;
  const now = d.clock.now();
  const [row] = await q(tx).select().from(deals).where(eq(deals.id, dealId)).for('update');
  if (!row && !OPENING_EVENTS.has(event)) throw fail('NOT_FOUND');
  if (row && input.expectedVersion !== undefined && row.version !== input.expectedVersion) throw fail('VERSION_CONFLICT', { current_version: row.version });

  const guardInput = (deal: DealFacts): GuardInput => ({
    tx, deal, actor, context, now, ports: d.ports, config: d.config, windows: d.windows,
    otherHeldDeal: async () => (await q(tx).select({ id: deals.id }).from(deals)
      .where(and(eq(deals.listingId, deal.listingId), ne(deals.id, deal.id), inArray(deals.status, [...HELD]))).limit(1)).length > 0,
  });

  let result: TransitionResult;
  let reference: string;
  if (!row) {
    const deal = await openingFacts(d, tx, dealId, actor, context);
    const { transition, to } = await evaluate({ ...guardInput(deal), event, from: null });
    reference = await references.deal(tx, now);
    const mandate = await d.ports.mandates.active(deal.listingId, tx);
    const [created] = await q(tx).insert(deals).values({
      id: dealId, reference, listingId: deal.listingId, renterId: deal.renterId, landlordId: deal.landlordId, agentId: deal.agentId,
      mandateId: mandate?.id ?? null, status: to, createdAt: now,
    }).onConflictDoNothing().returning({ version: deals.version });
    if (!created) throw fail('DEAL_ALREADY_OPEN'); // one_open_deal
    await q(tx).insert(dealParticipants).values([
      { dealId, userId: deal.renterId, role: 'renter' }, { dealId, userId: deal.landlordId, role: 'landlord' },
      ...(deal.agentId ? [{ dealId, userId: deal.agentId, role: 'agent' }] : []),
    ]);
    result = { dealId, transition: transition.id, from: null, to, version: created.version };
  } else {
    const from = row.status as DealStatus;
    const { transition, to } = await evaluate({ ...guardInput(row), event, from, exceptionFrom: row.exceptionFromStatus as DealStatus | null });
    reference = row.reference;
    const version = row.version + 1;
    await q(tx).update(deals).set({
      status: to, version,
      ...(transition.id === 'T28' ? { exceptionFromStatus: from } : transition.id === 'T31' ? { exceptionFromStatus: null } : {}),
      ...(TERMINAL.has(to) ? { closedAt: now, closeReason: event } : {}),
    }).where(eq(deals.id, dealId)).catch((e: unknown) => {
      throw isUniqueViolation(e, 'one_held_deal') ? fail('LISTING_HELD', {}, e) : e; // E13: the index has the last word
    });
    result = { dealId, transition: transition.id, from, to, version };
  }

  await d.audit(tx, {
    actor, action: `deal.${event}`, entity: { type: 'deal', id: dealId }, reason: context.reason,
    before: { status: result.from }, after: { status: result.to, version: result.version },
    evidence: { transition: result.transition, bid_id: context.bidId, terms_version: context.termsVersion, decision_id: context.decisionId, approval_id: context.approvalId },
  });
  const audience = await q(tx).select({ id: dealParticipants.userId }).from(dealParticipants)
    .where(and(eq(dealParticipants.dealId, dealId), isNull(dealParticipants.accessEndedAt)));
  await d.emit(tx, {
    type: 'deal.state_changed', aggregate: 'deal', aggregateId: dealId, dealId, audience: audience.map((a) => a.id),
    payload: { deal_id: dealId, reference, event, from: result.from, to: result.to, version: result.version },
  });
  d.telemetry.dealTransitions.inc({ event, to: result.to });
  return result;
};

type Patch = Partial<Pick<DealView, 'currentTermsVersion' | 'agreedTermsVersion' | 'payBy' | 'moveInOn' | 'renterConfirmedAt' | 'landlordConfirmedAt' | 'heldForReportAt' | 'agentId'>>;
const PATCHABLE: readonly (keyof Patch)[] = ['currentTermsVersion', 'agreedTermsVersion', 'payBy', 'moveInOn', 'renterConfirmedAt', 'landlordConfirmedAt', 'heldForReportAt', 'agentId'];
/** Writes the fields that aren't the state. Anything else, `status` above all, is dropped even if a caller forces it past the types. */
export const patchDeal = async (tx: Tx, dealId: Uuid, fields: Patch): Promise<void> => {
  const set = Object.fromEntries(PATCHABLE.filter((k) => fields[k] !== undefined).map((k) => [k, fields[k]]));
  if (Object.keys(set).length > 0) await q(tx).update(deals).set({ ...set, version: sql`${deals.version} + 1` }).where(eq(deals.id, dealId));
};

const openingFacts = async (d: DealMachineDeps, tx: Tx, id: Uuid, actor: Actor, context: TransitionContext): Promise<DealFacts> => {
  const listing = context.listingId ? await d.ports.listings.getForDeal(context.listingId, tx) : null;
  if (!listing || actor.type !== 'user') throw fail('NOT_FOUND');
  const agentId = (await d.ports.mandates.active(listing.id, tx))?.agentId ?? null;
  const lead = actor.role === 'agent' && context.renterId !== undefined;
  const renterId = lead ? context.renterId! : actor.id;
  if (lead && actor.id !== agentId) throw fail('MANDATE_SCOPE');
  if (renterId === listing.ownerId || renterId === agentId) throw fail('ROLE_NOT_ALLOWED'); // nobody deals with themselves
  return {
    id, listingId: listing.id, renterId, landlordId: listing.ownerId, agentId, currentTermsVersion: null, agreedTermsVersion: null,
    payBy: null, moveInOn: null, renterConfirmedAt: null, landlordConfirmedAt: null, heldForReportAt: null,
  };
};

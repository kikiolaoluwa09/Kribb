import { eq } from 'drizzle-orm';
import type { Actor, DealStatus, DealView, Kobo, Role, Tx, Uuid } from '../../contracts/index.js';
import type { EventPayload } from '../../contracts/events.js';
import type { AppContext } from '../../context.js';
import type { Action } from '../../policies/matrix.js';
import { ProviderError } from '../../adapters/guard.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail } from '../../platform/errors/index.js';
import { ZERO, negate } from '../../platform/money/index.js';

export type User = Extract<Actor, { type: 'user' }>;
export type Partner = Extract<Actor, { type: 'partner' }>;
export type Payment = typeof schema.payments.$inferSelect;
export type Payout = typeof schema.payouts.$inferSelect;
export type Transfer = typeof schema.transfers.$inferSelect;
export type Refund = typeof schema.refunds.$inferSelect;
export type PayoutAccount = typeof schema.payoutAccounts.$inferSelect;
export type Step = EventPayload<'money.step_due'>['step'];

export const system = (job: string): Actor => ({ type: 'system', job });
export const magnitude = (a: Kobo): Kobo => (a < ZERO ? negate(a) : a);
/** The partner answered no, so nothing moved and asking again won't help by itself. */
export const wasRejected = (e: unknown): boolean => e instanceof ProviderError && e.kind === 'rejected';

/** Locks, permission checks and outbox helpers that every money step shares. */
export const createStore = (ctx: AppContext) => {
  const deal = async (id: Uuid, tx?: Tx): Promise<DealView> => { const d = await ctx.ports.deals.get(id, tx); if (!d) throw fail('NOT_FOUND'); return d; };
  /** Always the home first and then the deal, like every other module, so two steps can wait for each other but never both. */
  const lockDeal = async (tx: Tx, id: Uuid): Promise<DealView> => {
    await ctx.ports.listings.lock((await deal(id, tx)).listingId, tx);
    return ctx.ports.deals.lock(id, tx);
  };
  const authorize = async (actor: User, action: Action, d: DealView, o: { tx?: Tx; accountStatus?: string } = {}): Promise<void> => {
    const people = await ctx.ports.deals.parties(d.id, o.tx);
    await ctx.authorize(actor, action, {
      resource: { ownerId: d.landlordId, participants: people.map((x) => ({ ...x, accessEndedAt: null })), open: true },
      context: { accountStatus: o.accountStatus ?? 'active' }, entity: { type: 'deal', id: d.id }, ...(o.tx ? { tx: o.tx } : {}),
    });
  };
  const audience = async (dealId: Uuid, tx: Tx, only?: Role[]): Promise<Uuid[]> => (await ctx.ports.deals.parties(dealId, tx)).filter((x) => !only || only.includes(x.role)).map((x) => x.userId);
  /** Hands work to the money queue once this transaction commits. */
  const next = async (tx: Tx, step: Step, id: Uuid, dealId: Uuid | null): Promise<void> => { await ctx.emit(tx, { type: 'money.step_due', aggregate: 'money', aggregateId: id, dealId, payload: { step, id } }); };
  /** The FinanceAlert rule in ops/alerts.yml pages on this. */
  const alert = (reason: string, about: { dealId?: Uuid | null; paymentId?: Uuid | null } = {}): void => {
    ctx.telemetry.financeAlerts.inc({ reason });
    ctx.logger.error('finance alert', { reason, deal_id: about.dealId ?? null, payment_id: about.paymentId ?? null });
  };
  const say = (tx: Tx, dealId: Uuid, event: string, more: object = {}) => ctx.ports.deals.systemMessage(dealId, 'payment', { event, ...more }, tx);
  /** While a difference is being looked into, this deal's money stays where it is (T28). */
  const frozen = (d: Pick<DealView, 'status'>): boolean => d.status === 'SETTLEMENT_EXCEPTION';
  /** Refuses quietly when the deal has moved on. For steps that react to something which already happened. */
  const tryTransition = async (tx: Tx, input: Parameters<AppContext['transitionDeal']>[1]): Promise<DealStatus | null> => {
    try { return (await ctx.transitionDeal(tx, input)).to; } catch (e) { if (e instanceof AppError && e.code === 'STATE_CHANGED') return null; throw e; }
  };
  const payment = async (id: Uuid, tx?: Tx): Promise<Payment | null> => (await ctx.db.on(tx).select().from(schema.payments).where(eq(schema.payments.id, id)))[0] ?? null;
  const lockPayment = async (tx: Tx, id: Uuid): Promise<Payment> => (await q(tx).select().from(schema.payments).where(eq(schema.payments.id, id)).for('update'))[0]!;
  /** Money from an unknown sender has no reference of its own when it came in on a payment we made. */
  const partnerRefOf = async (p: Payment, tx?: Tx): Promise<string> => {
    const ref = p.partnerRef ?? (p.originPaymentId ? (await payment(p.originPaymentId, tx))?.partnerRef : null);
    if (!ref) throw new Error('this payment never reached the partner');
    return ref;
  };
  return { deal, lockDeal, authorize, audience, next, alert, say, frozen, tryTransition, payment, lockPayment, partnerRefOf };
};
export type Store = ReturnType<typeof createStore>;

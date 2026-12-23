import { and, desc, eq, gt, inArray, isNotNull, lte, notExists, sql } from 'drizzle-orm';
import type { Recipient } from '../../contracts/adapters.js';
import type { PayoutAccountPort, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addHours, displayLagos } from '../../platform/time/index.js';
import { namesMatch } from './names.js';
import { system, type PayoutAccount, type User } from './store.js';

const { payoutAccounts: a, payoutFreezes: f } = schema;

/** Where landlords and agents are paid (R17). Only the partner's token, the last four digits and the name are kept. */
export const createPayoutAccounts = (ctx: AppContext) => {
  const count = (event: string) => ctx.telemetry.settlements.inc({ event });
  const audit = (tx: Tx, by: Parameters<AppContext['audit']>[1]['actor'], action: string, row: PayoutAccount, after: object) =>
    ctx.audit(tx, { actor: by, action: `payout_account.${action}`, entity: { type: 'payout_account', id: row.id }, before: { status: row.status }, after, evidence: { user_id: row.userId } });
  const frozenUntil = async (userId: Uuid, tx?: Tx): Promise<Date | null> =>
    (await ctx.db.on(tx).select({ until: f.until }).from(f).where(and(eq(f.userId, userId), gt(f.until, ctx.clock.now()))).orderBy(desc(f.until)).limit(1))[0]?.until ?? null;
  const dueNow = () => and(eq(a.status, 'security_wait'), isNotNull(a.activeFrom), lte(a.activeFrom, ctx.clock.now()),
    notExists(ctx.db.primary.select({ one: sql`1` }).from(f).where(and(eq(f.userId, a.userId), gt(f.until, ctx.clock.now())))));

  /** One change at a time for each person. */
  const lock = async (userId: Uuid, tx: Tx): Promise<void> => { await q(tx).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payout-account:${userId}`}, 0))`); };

  /** Swaps in an account whose wait is over. The old one stays active until this very moment. */
  const activateDue = async (userId: Uuid, tx: Tx): Promise<void> => {
    await lock(userId, tx);
    const [next] = await q(tx).select().from(a).where(and(eq(a.userId, userId), dueNow())).orderBy(desc(a.activeFrom)).limit(1).for('update');
    if (!next) return;
    await q(tx).update(a).set({ status: 'replaced' }).where(and(eq(a.userId, userId), eq(a.status, 'active')));
    await q(tx).update(a).set({ status: 'active' }).where(eq(a.id, next.id));
    await audit(tx, system('payout_accounts.activate'), 'activated', next, { status: 'active' });
    await ctx.emit(tx, { type: 'payout_account.activated', aggregate: 'payout_account', aggregateId: next.id, audience: [userId], payload: { user_id: userId, payout_destination_id: next.id } });
    count('account_activated');
  };
  /** The account money goes to right now, whether or not the job has run yet. */
  const active = async (userId: Uuid, tx: Tx): Promise<PayoutAccount | null> => {
    await activateDue(userId, tx);
    return (await q(tx).select().from(a).where(and(eq(a.userId, userId), eq(a.status, 'active'))))[0] ?? null;
  };
  const activateAll = async (): Promise<void> => {
    for (const { userId } of await ctx.db.primary.selectDistinct({ userId: a.userId }).from(a).where(dueNow()).limit(1000)) await ctx.db.tx((tx) => activateDue(userId, tx));
  };

  // ── Adding and stopping ─────────────────────────────────────
  const assertNotFrozen = async (userId: Uuid, tx?: Tx): Promise<void> => {
    const until = await frozenUntil(userId, tx);
    if (until) throw fail('STATE_CHANGED', { payout_accounts: 'frozen', until: until.toISOString() });
  };
  /** The number is passed to the partner here and is never written, logged or returned. */
  const add = async (actor: User, i: { bankCode: string; accountNumber: string }): Promise<PayoutAccount> => {
    await assertNotFrozen(actor.id);
    const legalName = await ctx.ports.identity.verifiedLegalName(actor.id);
    if (!legalName) throw fail('NAME_MISMATCH', { identity: 'not_verified' });
    const recipient = await ctx.adapters.payment.createRecipient({ userId: actor.id, ...i });
    const saved = await ctx.db.tx((tx) => save(tx, actor, i.bankCode, recipient, namesMatch(recipient.accountName, legalName)));
    if (!saved.nameMatch) throw fail('NAME_MISMATCH', { payout_account_id: saved.id });
    return saved;
  };
  const save = async (tx: Tx, actor: User, bankCode: string, r: Recipient, nameMatch: boolean): Promise<PayoutAccount> => {
    await lock(actor.id, tx);
    await assertNotFrozen(actor.id, tx); // a number change may have started while the partner answered
    const now = ctx.clock.now();
    // Only one account waits at a time; a newer one takes its place.
    if (nameMatch) await q(tx).update(a).set({ status: 'replaced' }).where(and(eq(a.userId, actor.id), eq(a.status, 'security_wait')));
    const activeFrom = nameMatch ? addHours(now, await ctx.config.getConfig('payout.security_wait_hours', now)) : null;
    const [row] = await q(tx).insert(a).values({ id: newId(), userId: actor.id, bankCode, accountLast4: r.last4, accountToken: r.accountId, accountName: r.accountName, nameMatch, status: nameMatch ? 'security_wait' : 'name_mismatch', activeFrom, createdAt: now }).returning();
    await ctx.audit(tx, { actor, action: nameMatch ? 'payout_account.added' : 'payout_account.name_mismatch', entity: { type: 'payout_account', id: row!.id }, after: { status: row!.status, active_from: activeFrom?.toISOString() ?? null } });
    if (activeFrom) await ctx.emit(tx, { type: 'payout_account.added', aggregate: 'payout_account', aggregateId: row!.id, audience: [actor.id], payload: { user_id: actor.id, payout_destination_id: row!.id, active_from: activeFrom.toISOString() } });
    count(nameMatch ? 'account_added' : 'account_name_mismatch');
    return row!;
  };
  /** "Stop this change". Whoever added it may be signed in as the owner, so sign-in is locked until a person has looked (R17). */
  const stop = async (tx: Tx, actor: User, id: Uuid): Promise<PayoutAccount> => {
    const [row] = await q(tx).select().from(a).where(and(eq(a.id, id), eq(a.userId, actor.id))).for('update');
    if (!row) throw fail('NOT_FOUND');
    if (row.status !== 'security_wait' && row.status !== 'active') throw fail('STATE_CHANGED', { status: row.status });
    const [stopped] = await q(tx).update(a).set({ status: 'stopped', stoppedAt: ctx.clock.now() }).where(eq(a.id, id)).returning();
    await audit(tx, actor, 'stopped', row, { status: 'stopped' });
    await ctx.ports.identity.lockSignIn(actor.id, 'payout_account_stopped', tx);
    await ctx.ports.identity.revokeAllSessions(actor.id, 'payout_account_stopped', tx);
    await ctx.emit(tx, { type: 'security.case_needed', aggregate: 'user', aggregateId: actor.id, payload: { user_id: actor.id, reason: 'payout_account_stopped', source_id: id } });
    count('account_stopped');
    return stopped!;
  };
  const list = (userId: Uuid): Promise<PayoutAccount[]> => ctx.db.primary.select().from(a).where(and(eq(a.userId, userId), inArray(a.status, ['active', 'security_wait', 'name_mismatch', 'stopped']))).orderBy(desc(a.id)).limit(20);

  /** By SMS and email, because whoever holds the app may not be its owner. */
  const warnOwner = async (accountId: Uuid): Promise<void> => {
    const [row] = await ctx.db.primary.select().from(a).where(eq(a.id, accountId));
    if (row?.status !== 'security_wait') return;
    const from = displayLagos(row.activeFrom!);
    await ctx.adapters.sms.send({ to: await ctx.ports.identity.revealPhone(row.userId, 'sms'), body: `A payout account ending ${row.accountLast4} was added to your Kribb account. It starts on ${from}. Not you? Open Payout accounts in Kribb and tap Stop this change.`, idempotencyKey: `payout-account-${row.id}` });
// The text is the one that counts. Failing here would send it again on every retry.
    await ctx.ports.comms.sendTransactionalEmail({ userId: row.userId, template: 'payout_account_added', data: { last4: row.accountLast4, active_from: from }, idempotencyKey: `payout-account-${row.id}` })
      .catch((e: unknown) => ctx.logger.error('payout account email not sent', { error_name: e instanceof Error ? e.name : typeof e }));
  };

  const port: PayoutAccountPort = {
    hasActive: async (userId, tx) => (await ctx.db.on(tx).select({ id: a.id }).from(a).where(and(eq(a.userId, userId), sql`(${eq(a.status, 'active')} OR ${dueNow()})`)).limit(1)).length > 0,
    freezeChanges: async (userId, until, reason, tx) => {
      const freeze = async (t: Tx) => {
        await q(t).insert(f).values({ id: newId(), userId, until, reason, createdAt: ctx.clock.now() });
        await ctx.audit(t, { actor: system('payout_accounts.freeze'), action: 'payout_account.frozen', entity: { type: 'user', id: userId }, after: { until: until.toISOString() }, reason });
      };
      await (tx ? freeze(tx) : ctx.db.tx(freeze));
    },
  };
  return { port, active, activateAll, add, stop, list, warnOwner, frozenUntil };
};
export type PayoutAccounts = ReturnType<typeof createPayoutAccounts>;

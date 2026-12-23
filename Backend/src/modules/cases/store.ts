import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { Actor, DealView, Role, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import type { Action } from '../../policies/matrix.js';
import type { Resource } from '../../policies/types.js';
import { q, schema } from '../../platform/db/index.js';
import { fail } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addWorkingDays } from '../../platform/time/index.js';

const { cases: c, caseParties: p, caseDecisions: d, caseMessages: msg, holidays } = schema;
export type Case = typeof c.$inferSelect;
export type CaseParty = typeof p.$inferSelect;
export type Decision = typeof d.$inferSelect;
export type Outcome = 'release' | 'refund' | 'not_upheld';
export type User = Extract<Actor, { type: 'user' }>;
export type Staff = Extract<Actor, { type: 'staff' }>;
/** G-02: nobody has decided it yet. The one_open_case index lists the same three. */
export const UNDECIDED = ['awaiting_reply', 'evidence_requested', 'ready_to_decide'];
export const isUndecided = (x: Pick<Case, 'status'>): boolean => UNDECIDED.includes(x.status);
export const system = (job: string): Actor => ({ type: 'system', job });
export const isLead = (actor: Staff): boolean => actor.roles.includes('case_lead');

/** Locks, permission checks and the small writes that every step of a case shares. */
export const createStore = (ctx: AppContext) => {
  const get = async (id: Uuid, tx?: Tx): Promise<Case> => { const [row] = await ctx.db.on(tx).select().from(c).where(eq(c.id, id)); if (!row) throw fail('NOT_FOUND'); return row; };
  const set = async (tx: Tx, id: Uuid, fields: Partial<typeof c.$inferInsert>): Promise<Case> => (await q(tx).update(c).set(fields).where(eq(c.id, id)).returning())[0]!;
  /** Always the home, then the deal, then the case, like the money module, so two steps can wait for each other but never both. */
  const lockDeal = async (tx: Tx, dealId: Uuid): Promise<DealView> => {
    const deal = await ctx.ports.deals.get(dealId, tx);
    if (!deal) throw fail('NOT_FOUND');
    await ctx.ports.listings.lock(deal.listingId, tx);
    return ctx.ports.deals.lock(dealId, tx);
  };
  const lock = async (tx: Tx, id: Uuid): Promise<{ row: Case; deal: DealView | null }> => {
    const { dealId } = await get(id, tx);
    const deal = dealId ? await lockDeal(tx, dealId) : null;
    const [row] = await q(tx).select().from(c).where(eq(c.id, id)).for('update');
    return { row: row!, deal };
  };
  /** The one case nobody has decided yet, if there is one. */
  const undecidedOn = async (tx: Tx, dealId: Uuid): Promise<Case | null> => (await q(tx).select().from(c).where(and(eq(c.dealId, dealId), inArray(c.status, UNDECIDED))))[0] ?? null;

  const openSecurityOn = async (tx: Tx, userId: Uuid): Promise<number> => (await q(tx).select({ id: c.id }).from(c).where(and(eq(c.subjectUserId, userId), eq(c.kind, 'security'), inArray(c.status, UNDECIDED)))).length;

  const parties = (caseId: Uuid, tx?: Tx): Promise<CaseParty[]> => ctx.db.on(tx).select().from(p).where(eq(p.caseId, caseId)).orderBy(asc(p.role), asc(p.userId));
  /** Who may still see it: an agent whose mandate no longer covers the deal is left out. */
  const audience = async (row: Case, tx?: Tx): Promise<{ userId: Uuid; role: Role | 'subject' }[]> => (row.dealId ? ctx.ports.deals.parties(row.dealId, tx) : row.subjectUserId ? [{ userId: row.subjectUserId, role: 'subject' as const }] : []);

  // ── Permissions ─────────────────────────────────────────────
  const asParty = async (actor: User, row: Pick<Case, 'dealId' | 'subjectUserId'>, tx?: Tx): Promise<Resource> => {
    if (!row.dealId) return { participants: row.subjectUserId ? [{ userId: row.subjectUserId, role: actor.role, accessEndedAt: null }] : [], agentHostedInspection: true };
    const [people, mandate] = [await ctx.ports.deals.parties(row.dealId, tx), await ctx.ports.mandates.forDeal(row.dealId, tx)];
    return { participants: people.map((x) => ({ ...x, accessEndedAt: null })), mandate: mandate && { agentId: mandate.agentId, active: true, editScope: mandate.editScope, agencyOwnerId: null, teamSharing: false } };
  };
  const authorize = async (actor: User, action: Action, row: Pick<Case, 'dealId' | 'subjectUserId'> & { id: Uuid | null; status?: string }, o: { tx?: Tx; accountStatus?: string } = {}): Promise<void> => {
    await ctx.authorize(actor, action, {
      resource: { ...(await asParty(actor, row, o.tx)), open: row.status !== 'closed' }, context: { accountStatus: o.accountStatus ?? 'active' },
      entity: row.id ? { type: 'case', id: row.id } : { type: 'deal', id: row.dealId }, ...(o.tx ? { tx: o.tx } : {}),
    });
  };
  /** 4.4: `staffId`, if they are related to anyone in the case. */
  const relatedTo = async (staffId: Uuid, caseId: Uuid, tx?: Tx): Promise<Uuid[]> => {
    const known = new Set(await ctx.ports.identity.relatedUsers(staffId, tx));
    return known.size > 0 && (await parties(caseId, tx)).some((x) => known.has(x.userId)) ? [staffId] : [];
  };
  const authorizeStaff = async (actor: Staff, action: Action, row: Case, o: { tx?: Tx; ip?: string; facts?: Resource } = {}): Promise<void> => {
    await ctx.authorize(actor, action, {
      resource: { ...o.facts, assigneeId: row.assigneeId, relatedStaffIds: await relatedTo(actor.id, row.id, o.tx) }, context: { accountStatus: 'active' },
      entity: { type: 'case', id: row.id }, ...(o.tx ? { tx: o.tx } : {}), ...(o.ip ? { ip: o.ip } : {}),
    });
  };

  // ── Decisions ───────────────────────────────────────────────
  const decisions = (caseId: Uuid, tx?: Tx): Promise<Decision[]> => ctx.db.on(tx).select().from(d).where(eq(d.caseId, caseId)).orderBy(asc(d.id));
  /** The one that counts for this stage: final, or waiting for its second person. */
  const standing = async (caseId: Uuid, kind: 'decision' | 'review', tx?: Tx): Promise<Decision | null> => (await ctx.db.on(tx).select().from(d).where(and(eq(d.caseId, caseId), eq(d.kind, kind), ne(d.approvalStatus, 'rejected'))))[0] ?? null;
  /** Decisions on this deal that still have to be approved or carried out. */
  const unfinished = async (tx: Tx, dealId: Uuid): Promise<{ kind: string }[]> => q(tx).select({ kind: c.kind }).from(d).innerJoin(c, eq(c.id, d.caseId))
    .where(and(eq(c.dealId, dealId), ne(d.approvalStatus, 'rejected'), isNull(d.carriedOutAt), isNull(d.supersededAt)));

  // ── Shared writes ───────────────────────────────────────────
  const audit = (tx: Tx, actor: Actor, action: string, row: Case, more: { before?: object; after?: object; reason?: string; evidence?: object } = {}) =>
    ctx.audit(tx, { actor, action: `case.${action}`, entity: { type: 'case', id: row.id }, ...more, evidence: { deal_id: row.dealId, ...more.evidence } });
  const count = (event: string, kind: string): void => { ctx.telemetry.cases.inc({ event, kind }); };
  /** A line in the deal's chat, so that everyone there sees something happened. It says what, never why. */
  const say = async (tx: Tx, row: Case, event: string, more: object = {}): Promise<void> => { if (row.dealId) await ctx.ports.deals.systemMessage(row.dealId, 'case', { event, case_id: row.id, reference: row.reference, ...more }, tx); };
  const write = async (tx: Tx, row: Case, from: { type: 'system' } | { type: 'user' | 'staff'; id: Uuid }, body: string) =>
    (await q(tx).insert(msg).values({ id: newId(), caseId: row.id, senderType: from.type, senderId: from.type === 'system' ? null : from.id, body, createdAt: ctx.clock.now() }).returning())[0]!;
  const workingDays = async (tx: Tx, from: Date, n: number): Promise<Date> => addWorkingDays(from, n, 'case', new Set((await q(tx).select({ day: holidays.day }).from(holidays)).map((h) => h.day)));
  const config = async (key: 'case.reply_working_days' | 'case.decide_working_days' | 'case.review_window_days' | 'case.review_decide_working_days' | 'case.decision_hold_days') => ctx.config.getConfig(key, ctx.clock.now());

  return { get, set, lockDeal, lock, undecidedOn, openSecurityOn, parties, audience, authorize, authorizeStaff, relatedTo, decisions, standing, unfinished, audit, count, say, write, workingDays, config };
};
export type Store = ReturnType<typeof createStore>;

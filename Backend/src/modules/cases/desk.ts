import { and, asc, eq, exists, inArray, isNull, ne, notExists, or, sql, type SQL } from 'drizzle-orm';
import type { Kobo, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { afterCursor, decodeCursor } from '../../platform/http/pagination.js';
import { newId } from '../../platform/ids.js';
import { ZERO, sum } from '../../platform/money/index.js';
import type { CaseClock } from './case-clock.js';
import { UNDECIDED, isUndecided, type Case, type Staff, type Store } from './store.js';

const { cases: c, caseParties: p, caseDecisions: d, evidenceRequests: er } = schema;
export const QUEUES = ['all', 'mine', 'unassigned', 'ready', 'awaiting_approval', 'review', 'on_hold', 'security'] as const;
export type Queue = (typeof QUEUES)[number];
/** Landlord Pro first (fast_disputes), then the soonest deadline. It is text, so that one cursor covers both. */
const ORDER = sql<string>`((CASE WHEN ${c.priority} THEN '0' ELSE '1' END) || to_char(${c.decideBy} AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS'))`;

/** What staff do before anyone decides: find a case, hand it out, ask for more, write to people. */
export const createDesk = (ctx: AppContext, { store, clock }: { store: Store; clock: CaseClock }) => {
  const db = ctx.db.primary;
  const pending = (): SQL => exists(db.select({ one: sql`1` }).from(d).where(and(eq(d.caseId, c.id), eq(d.approvalStatus, 'pending'))));
  const onHold = (): SQL => and(eq(c.status, 'decided'), exists(db.select({ one: sql`1` }).from(d).where(and(eq(d.caseId, c.id), ne(d.approvalStatus, 'rejected'), isNull(d.carriedOutAt), isNull(d.supersededAt)))))!;
  const work = (): SQL => or(inArray(c.status, [...UNDECIDED, 'review_requested']), onHold())!;
  const filter = (queue: Queue, me: Uuid): SQL | undefined => ({
    all: undefined, mine: eq(c.assigneeId, me), unassigned: isNull(c.assigneeId), ready: and(eq(c.status, 'ready_to_decide'), ne(c.kind, 'security'), sql`NOT ${pending()}`),
    awaiting_approval: pending(), review: eq(c.status, 'review_requested'), on_hold: onHold(), security: eq(c.kind, 'security'),
  })[queue];

  /** Cases about people this reviewer knows are left out, money included. */
  const queue = async (actor: Staff, i: { queue: Queue; limit: number; cursor?: string | undefined }) => {
    await ctx.authorize(actor, 'case.queue', { resource: { relatedStaffIds: [] }, context: { accountStatus: 'active' }, entity: { type: 'case', id: null } });
    const known = await ctx.ports.identity.relatedUsers(actor.id);
    const where = and(work(), filter(i.queue, actor.id), known.length > 0 ? notExists(db.select({ one: sql`1` }).from(p).where(and(eq(p.caseId, c.id), inArray(p.userId, known)))) : undefined);
    const rows = await db.select({ row: c, order: ORDER, approval: sql<boolean>`${pending()}` }).from(c).where(and(where, afterCursor(decodeCursor('deadline', i.cursor), ORDER, c.id, 'asc'))).orderBy(asc(ORDER), asc(c.id)).limit(i.limit + 1);
    const deals = (await db.selectDistinct({ id: c.dealId }).from(c).where(where)).flatMap((x) => (x.id ? [x.id] : []));
    const held = await ctx.ports.payments.heldForDeals(deals);
    return { rows: rows.map((x) => ({ ...x, held: (x.row.dealId ? held.get(x.row.dealId) : undefined) ?? ZERO })), total: sum([...held.values()] as Kobo[]) };
  };

  const assign = async (tx: Tx, actor: Staff, id: Uuid, staffId: Uuid): Promise<Case> => {
    const { row } = await store.lock(tx, id);
    await store.authorizeStaff(actor, 'case.assign', row, { tx });
    if (row.status === 'closed') throw fail('STATE_CHANGED', { case: row.status });
    const person = await ctx.ports.identity.activeStaff(staffId, tx);
    if (!person?.roles.some((r) => r === 'case_reviewer' || r === 'case_lead')) throw invalidField('staff_id', 'not_a_case_reviewer');
    if ((await store.relatedTo(staffId, id, tx)).length > 0) throw invalidField('staff_id', 'conflict_of_interest');
    const first = row.status === 'review_requested' ? await store.standing(id, 'decision', tx) : null;
    if (first && [first.decidedBy, first.approvedBy].includes(staffId)) throw invalidField('staff_id', 'decided_this_case'); // R27
    const next = await store.set(tx, id, { assigneeId: staffId });
    await store.audit(tx, actor, 'assigned', row, { before: { assignee_id: row.assigneeId }, after: { assignee_id: staffId } });
    store.count('assigned', row.kind);
    return next;
  };

  /** Stops the decision clock until it is answered or runs out. A second request keeps it stopped; it doesn't stop it twice. */
  const askForEvidence = async (tx: Tx, actor: Staff, id: Uuid, i: { userId: Uuid; what: string; workingDays: number }) => {
    const { row: found } = await store.lock(tx, id);
    await store.authorizeStaff(actor, 'case.work', found, { tx });
    const row = await clock.settle(tx, found);
    if (!isUndecided(row) || (await store.standing(id, 'decision', tx))) throw fail('STATE_CHANGED', { case: row.status });
    if (!(await store.audience(row, tx)).some((x) => x.userId === i.userId)) throw invalidField('user_id', 'not_a_party');
    const now = ctx.clock.now();
    const [request] = await q(tx).insert(er).values({ id: newId(), caseId: id, targetUser: i.userId, what: i.what, dueAt: await store.workingDays(tx, now, i.workingDays), requestedBy: actor.id, createdAt: now }).returning();
    const next = await store.set(tx, id, { status: 'evidence_requested', clockPausedAt: row.clockPausedAt ?? now });
    await store.audit(tx, actor, 'evidence_requested', row, { before: { status: row.status }, after: { status: next.status }, evidence: { request_id: request!.id, target_user: i.userId } });
    await ctx.emit(tx, { type: 'case.evidence_requested', aggregate: 'case', aggregateId: id, dealId: row.dealId, audience: [i.userId], payload: { case_id: id, deal_id: row.dealId, request_id: request!.id, due_at: request!.dueAt!.toISOString() } });
    store.count('evidence_requested', row.kind);
    return { row: next, request: request! };
  };
  const message = async (tx: Tx, actor: Staff, id: Uuid, body: string): Promise<Case> => {
    const { row } = await store.lock(tx, id);
    await store.authorizeStaff(actor, 'case.work', row, { tx });
    if (row.status === 'closed') throw fail('STATE_CHANGED', { case: row.status });
    const sent = await store.write(tx, row, { type: 'staff', id: actor.id }, body);
    await store.audit(tx, actor, 'message_sent', row, { evidence: { message_id: sent.id } });
    await store.say(tx, row, 'case_message');
    return row;
  };
  return { queue, assign, askForEvidence, message };
};
export type Desk = ReturnType<typeof createDesk>;

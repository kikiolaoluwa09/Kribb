import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import type { UploadUrl } from '../../platform/uploads/index.js';
import type { CaseClock } from './case-clock.js';
import { isUndecided, type Case, type Store, type User } from './store.js';

const { caseParties: p, caseEvidence: ev, caseEvidenceFiles: f, evidenceRequests: er } = schema;
export const EVIDENCE = 'case_evidence';
export const EVIDENCE_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
export const EVIDENCE_BYTES = 20 * 1024 * 1024;
export const EVIDENCE_FILES = 10;

/** What the people in a case send: messages, evidence, and one request each to look again. */
export const createReplies = (ctx: AppContext, { store, clock }: { store: Store; clock: CaseClock }) => {
  /** Still being looked at, so there is someone to read it. */
  const takesReplies = (row: Case): void => { if (!isUndecided(row) && row.status !== 'review_requested') throw fail('STATE_CHANGED', { case: row.status }); };
  const replied = async (tx: Tx, row: Case, userId: Uuid): Promise<void> => {
    await q(tx).update(p).set({ repliedAt: ctx.clock.now() }).where(and(eq(p.caseId, row.id), eq(p.userId, userId), isNull(p.repliedAt)));
  };

  const uploadUrl = async (actor: User, id: Uuid, i: { content_type: string; size: number; media_id?: Uuid | undefined }): Promise<UploadUrl> => {
    const row = await store.get(id);
    await store.authorize(actor, 'case.add_evidence', row);
    takesReplies(row);
    return ctx.uploads.requestUrl({ owner: actor.id, purpose: EVIDENCE, content_type: i.content_type, size: i.size, ...(i.media_id ? { media_id: i.media_id } : {}) });
  };
  /** Counts as a reply, and as the answer to whatever this person was asked for. */
  const addEvidence = async (tx: Tx, actor: User, id: Uuid, i: { note?: string | undefined; files: { media_id: Uuid; caption?: string | undefined }[] }): Promise<Case> => {
    const { row: found } = await store.lock(tx, id);
    await store.authorize(actor, 'case.add_evidence', found, { tx });
    takesReplies(found);
    const row = await clock.settle(tx, found); // a request that has run out can't be answered late to stretch the pause
    const ids = i.files.map((x) => x.media_id);
    if (new Set(ids).size !== ids.length || (ids.length > 0 && (await q(tx).select({ id: f.mediaId }).from(f).where(inArray(f.mediaId, ids))).length > 0)) throw invalidField('files', 'already_used');
    for (const media_id of ids) await ctx.uploads.complete({ owner: actor.id, media_id, purpose: EVIDENCE }, tx);
    if ([...(await ctx.uploads.states(ids, tx)).values()].some((x) => x.status === 'rejected')) throw invalidField('files', 'rejected');

    const now = ctx.clock.now();
    const answered = isUndecided(row) ? await q(tx).update(er).set({ answeredAt: now }).where(and(eq(er.caseId, id), eq(er.targetUser, actor.id), isNull(er.answeredAt), isNull(er.lapsedAt))).returning({ id: er.id }) : [];
    const [made] = await q(tx).insert(ev).values({ id: newId(), caseId: id, authorId: actor.id, kind: answered.length > 0 ? 'answer' : 'statement', note: i.note ?? null, createdAt: now }).returning();
    if (ids.length > 0) await q(tx).insert(f).values(i.files.map((x, position) => ({ mediaId: x.media_id, evidenceId: made!.id, caption: x.caption ?? null, position })));
    await replied(tx, row, actor.id);
    await store.audit(tx, actor, 'evidence_added', row, { evidence: { evidence_id: made!.id, files: ids.length, answers: answered.length } });
    await store.say(tx, row, 'case_evidence_added');
    store.count('evidence_added', row.kind);
    return clock.settle(tx, row);
  };
  const message = async (tx: Tx, actor: User, id: Uuid, body: string): Promise<Case> => {
    const { row } = await store.lock(tx, id);
    await store.authorize(actor, 'case.add_evidence', row, { tx });
    takesReplies(row);
    const sent = await store.write(tx, row, { type: 'user', id: actor.id }, body);
    await replied(tx, row, actor.id);
    await store.audit(tx, actor, 'message_sent', row, { evidence: { message_id: sent.id } });
    await store.say(tx, row, 'case_message');
    return clock.settle(tx, row);
  };

  /** FR-14.5. The decision stands meanwhile. If the other side has asked too, both go into the same review. */
  const requestReview = async (tx: Tx, actor: User, id: Uuid, reason: string): Promise<Case> => {
    const { row } = await store.lock(tx, id);
    await store.authorize(actor, 'case.request_review', row, { tx });
    if (!row.decidedAt || !row.reviewUntil) throw fail('STATE_CHANGED', { case: row.status });
    const now = ctx.clock.now();
    if (now >= (await ctx.windows.effectiveDeadline(row.reviewUntil, { from: row.decidedAt, tx }))) throw fail('REVIEW_WINDOW_CLOSED');
    if (row.status !== 'decided' && row.status !== 'review_requested') throw fail('STATE_CHANGED', { case: row.status });
    const [mine] = await q(tx).update(p).set({ reviewRequestedAt: now, reviewReason: reason }).where(and(eq(p.caseId, id), eq(p.userId, actor.id), isNull(p.reviewRequestedAt))).returning();
    if (!mine) throw fail('STATE_CHANGED', { review: 'already_requested' });
    await store.audit(tx, actor, 'review_requested', row, { before: { status: row.status }, after: { status: 'review_requested' }, reason });
    if (row.status === 'review_requested') return row;
    const first = await store.standing(id, 'decision', tx);
    const next = await store.set(tx, id, {
      status: 'review_requested', decideBy: await store.workingDays(tx, now, await store.config('case.review_decide_working_days')), warnedAt: null,
      ...(row.assigneeId === first?.decidedBy || row.assigneeId === first?.approvedBy ? { assigneeId: null } : {}), // R27: someone else has to take it
    });
    await store.say(tx, next, 'case_review_requested');
    store.count('review_requested', row.kind);
    return next;
  };
  return { uploadUrl, addEvidence, message, requestReview };
};
export type Replies = ReturnType<typeof createReplies>;

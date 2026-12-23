import { and, eq, isNull } from 'drizzle-orm';
import type { Tx } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { addMs } from '../../platform/time/index.js';
import { UNDECIDED, system, type Case, type Store } from './store.js';

const { evidenceRequests: er } = schema;

/** Works out where a case stands from what has arrived and what has run out. It never decides anything (R4). */
export const createCaseClock = (ctx: AppContext, { store }: { store: Store }) => {
  /** Someone still has to reply, and still has time to. */
  const waitingForReply = async (tx: Tx, row: Case): Promise<boolean> => {
    if (!row.replyDue || ctx.clock.now() >= (await ctx.windows.effectiveDeadline(row.replyDue, { from: row.createdAt!, tx }))) return false;
    const here = new Set((await store.audience(row, tx)).map((x) => x.userId));
    return (await store.parties(row.id, tx)).some((x) => x.mustReply && !x.repliedAt && here.has(x.userId));
  };
  /** Ends requests that ran out, at the moment they did rather than when someone noticed. True if any is still open. */
  const lapse = async (tx: Tx, row: Case): Promise<boolean> => {
    let open = false;
    for (const r of await q(tx).select().from(er).where(and(eq(er.caseId, row.id), isNull(er.answeredAt), isNull(er.lapsedAt)))) {
      const due = await ctx.windows.effectiveDeadline(r.dueAt!, { from: r.createdAt!, tx });
      if (ctx.clock.now() < due) open = true;
      else await q(tx).update(er).set({ lapsedAt: due }).where(eq(er.id, r.id));
    }
    return open;
  };
  /** Call with the case locked, before relying on its status. Running it again changes nothing. */
  const settle = async (tx: Tx, row: Case): Promise<Case> => {
    if (!UNDECIDED.includes(row.status)) return row;
    const asked = await lapse(tx, row);
    const change: Partial<Case> = {};
    if (!asked && row.clockPausedAt) {
      const ended = (await q(tx).select().from(er).where(eq(er.caseId, row.id))).map((r) => (r.answeredAt ?? r.lapsedAt)!.getTime());
      const paused = Math.max(0, Math.max(...ended) - row.clockPausedAt.getTime());
      Object.assign(change, { clockPausedAt: null, warnedAt: null, decideBy: addMs(row.decideBy!, paused) });
    }
    const status = asked ? 'evidence_requested' : (await waitingForReply(tx, row)) ? 'awaiting_reply' : 'ready_to_decide';
    if (status !== row.status) {
      change.status = status;
      if (status === 'ready_to_decide') { await store.audit(tx, system('cases.clock'), 'ready', row, { before: { status: row.status }, after: { status } }); store.count('ready', row.kind); }
    }
    return Object.keys(change).length > 0 ? store.set(tx, row.id, change) : row;
  };
  return { settle };
};
export type CaseClock = ReturnType<typeof createCaseClock>;

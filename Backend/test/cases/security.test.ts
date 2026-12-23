import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Uuid } from '../../src/contracts/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { until } from '../helpers/harness.js';
import { useCases } from '../helpers/cases.js';

const c = useCases({ workers: true });
const { h, p, ok } = c;
const casesOf = (userId: Uuid) => c.db().select().from(schema.cases).where(eq(schema.cases.subjectUserId, userId));
const needed = (userId: Uuid, reason: 'not_me' | 'number_change_review' | 'payout_account_stopped' = 'not_me', sourceId = newId()) =>
  h.ctx.db.tx((tx) => h.ctx.emit(tx, { type: 'security.case_needed', aggregate: 'user', aggregateId: userId, payload: { user_id: userId, reason, source_id: sourceId } }));
/** A locked account with its case, given to a reviewer. */
const locked = async () => {
  const user = await c.user('renter');
  await c.db().update(schema.users).set({ status: 'locked' }).where(eq(schema.users.id, user.id));
  await needed(user.id);
  await until(async () => (await casesOf(user.id)).length === 1);
  const [ngozi, lead] = [await c.reviewer(), await c.leader()];
  const { id } = (await casesOf(user.id))[0]!;
  await ok(p.post(`/v1/ops/cases/${id}/assign`, { staff_id: ngozi.id }, lead.token));
  return { user, id, ngozi, lead };
};
const accountOf = async (id: Uuid) => (await c.db().select().from(schema.users).where(eq(schema.users.id, id)))[0]!.status;

describe('security cases', () => {
  it('[FR-14.1] open by themselves, without a deal, once for each cause', async () => {
    const user = await c.user('landlord');
    const source = newId();
    await needed(user.id, 'payout_account_stopped', source); await needed(user.id, 'payout_account_stopped', source); await needed(user.id, 'number_change_review');
    await until(async () => (await casesOf(user.id)).length === 2);
    await new Promise((r) => setTimeout(r, 200));
    const rows = await casesOf(user.id);
    expect(rows.map((x) => [x.kind, x.dealId, x.status]), 'two').toEqual([['security', null, 'ready_to_decide'], ['security', null, 'ready_to_decide']]);
    expect((await c.events('case.opened', rows[0]!.id))[0]!.audience).toEqual([]); // whoever has the account isn't warned
  });
  it('[FR-14.3] use the same queue, and have no decision about money', async () => {
    const x = await locked();
    expect(((await ok(p.get('/v1/ops/cases?queue=security', x.ngozi.token))).data as { id: string }[]).map((y) => y.id)).toContain(x.id);
    expect(await c.desk(x.id, x.ngozi)).toMatchObject({ kind: 'security', security_reason: 'not_me', can_decide: false, cannot_decide_because: 'no_decision_needed', deal: null, terms: null, outcomes: [] });
    expect((await c.decide(x, 'refund')).code).toBe('STATE_CHANGED');
  });
  it('[FR-14.4] closing one can let the person sign in again, with a reason on record', async () => {
    const x = await locked();
    await ok(p.post(`/v1/ops/cases/${x.id}/close`, { reason: 'Spoke to them and checked their ID.', restore_sign_in: true }, x.ngozi.token));
    expect([await accountOf(x.user.id), (await c.row(x.id)).status]).toEqual(['active', 'closed']);
    expect((await c.audits(x.id)).at(-1)).toMatchObject({ action: 'case.closed', actorId: x.ngozi.id, reason: 'Spoke to them and checked their ID.' });
    const [unlocked] = await c.db().select().from(schema.auditLog).where(eq(schema.auditLog.entityId, x.user.id));
    expect(unlocked).toMatchObject({ action: 'user.unlocked', actorId: x.ngozi.id });
  });
  it('[FR-14.4][ERR CASE_OPEN] but not while there is another one about them', async () => {
    const x = await locked();
    await needed(x.user.id, 'number_change_review');
    await until(async () => (await casesOf(x.user.id)).length === 2);
    expect((await p.post(`/v1/ops/cases/${x.id}/close`, { reason: 'x', restore_sign_in: true }, x.ngozi.token)).code).toBe('CASE_OPEN');
    expect([await accountOf(x.user.id), (await c.row(x.id)).status]).toEqual(['locked', 'ready_to_decide']);
    await ok(p.post(`/v1/ops/cases/${x.id}/close`, { reason: 'Handled in the other one.' }, x.ngozi.token));
    expect(await accountOf(x.user.id)).toBe('locked');
  });
});

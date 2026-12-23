import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { DAYS } from '../clock.js';
import { WHY, useCases } from '../helpers/cases.js';

const c = useCases();
const { h, p, ok } = c;
const worked = () => c.ready(c.disputed(c.funded(c.withAgentPayable())));
const checks = (what: string, id: string, by: { token: string }, body: object = {}) => p.post(`/v1/ops/decisions/${id}/${what}`, body, by.token);

describe('a decision', () => {
  it('[FR-14.4][T22] a refund returns all ₦2,788,000 to the renter', async () => {
    const d = await worked();
    expect(await ok(c.decide(d, 'refund'))).toMatchObject({ outcome: 'refund', approval: 'not_required', case: { status: 'decided' } });
    await c.drain(); await c.bankRefunds();
    expect([await c.status(d.r.dealId), await c.held(d.r.dealId), (await c.refunds(d.r.dealId)).map((x) => x.amount)]).toEqual(['REFUNDED', 0, [278_800_000]]);
    for (const u of [d.r.renter, d.r.owner, d.r.agent!]) expect((await c.page(d.id, u)).decision).toMatchObject({ outcome: 'refund', reason: WHY });
    expect((await c.events('case.decided', d.id)).map((e) => e.payload)).toEqual([{ case_id: d.id, deal_id: d.r.dealId, stage: 'decision', outcome: 'refund' }]);
    expect((await c.audits(d.id)).find((a) => a.action === 'case.decided')).toMatchObject({ actorId: d.ngozi.id, reason: WHY });
    await c.sound();
  });
  it('[FR-14.4][T21][FR-14.6] a release pays ₦2,464,000, ₦240,000 and ₦84,000', async () => {
    const d = await worked();
    const made = await ok(c.decide(d, 'release'));
    expect(made).toMatchObject({ approval: 'pending', case: { status: 'ready_to_decide' } });
    await ok(c.approve(made.id, d.lead));
    await c.drain(); await c.bankPays();
    expect(await c.status(d.r.dealId)).toBe('SETTLED');
    expect((await c.transfers(d.r.dealId)).map((x) => x.amount).sort((a, b) => Number(b) - Number(a))).toEqual([246_400_000, 24_000_000, 8_400_000]);
    await c.sound();
  });
  it('[FR-14.4][ERR VALIDATION_FAILED] needs a reason, and there is no amount to choose', async () => {
    const d = await c.ready(c.disputed());
    const send = (body: object) => p.post(`/v1/ops/cases/${d.id}/decision`, body, d.ngozi.token);
    for (const body of [{ outcome: 'refund' }, { outcome: 'refund', reason: '  ' }, { outcome: 'refund', reason: 'x', refund_amount: 1 }, { outcome: 'half', reason: 'x' }, { outcome: 'not_upheld', reason: 'x' }]) expect((await send(body)).code, JSON.stringify(body)).toBe('VALIDATION_FAILED');
    expect(await c.decisions(d.id)).toEqual([]);
  });
  it('[FR-14.2][ERR STATE_CHANGED] waits until everyone has replied or run out of time', async () => {
    const d = await c.disputed();
    expect((await c.decide(d, 'refund')).code).toBe('STATE_CHANGED');
    h.clock.advance(3 * DAYS);
    await ok(c.decide(d, 'refund')); // it doesn't have to wait for the job to notice
  });
  it('[T32] and [T33] can be made while the deal still waits for a confirmation', async () => {
    const [a, b] = [await c.ready(c.unconfirmed('renter')), await c.ready(c.unconfirmed())];
    await c.decided(a, 'release'); await c.decided(b, 'refund');
    await c.drain(); await c.bankPays(); await c.bankRefunds();
    expect([await c.status(a.r.dealId), await c.status(b.r.dealId)]).toEqual(['SETTLED', 'REFUNDED']);
  });
  it('[T20][T29] a cancellation is refunded or not upheld', async () => {
    const asked = async () => {
      const r = await c.funded(c.directPayable());
      const x = await ok(p.post(`/v1/deals/${r.dealId}/cancellation`, { reason: 'Changed my mind' }, r.renter.token));
      await ok(p.post(`/v1/deals/${r.dealId}/cancellation/${x.id}/decline`, {}, r.owner.token));
      const [row] = await c.onDeal(r.dealId);
      expect([row!.kind, await c.status(r.dealId)]).toEqual(['cancellation', 'CANCELLATION_REQUESTED']);
      return c.ready(c.staffed(r, row!.id));
    };
    const [yes, no] = [await asked(), await asked()];
    expect((await c.desk(yes.id, yes.ngozi)).outcomes).toEqual(['refund', 'not_upheld']);
    expect((await c.decide(yes, 'release')).code).toBe('VALIDATION_FAILED');
    expect((await p.post(`/v1/ops/cases/${yes.id}/close`, { reason: 'x' }, yes.ngozi.token)).code).toBe('STATE_CHANGED');
    await ok(c.decide(yes, 'refund')); await ok(c.decide(no, 'not_upheld'));
    await c.drain(); await c.bankRefunds();
    expect([await c.status(yes.r.dealId), await c.status(no.r.dealId)]).toEqual(['REFUNDED', 'FUNDED']);
    expect(await c.held(no.r.dealId)).toBe(250_000_000);
    expect(await h.ctx.db.tx((tx) => h.ctx.ports.cases.blocksRelease(no.r.dealId, tx))).toBe(false);
  });
  it('[FR-14.4][R15] a written decision can’t be changed or deleted', async () => {
    const d = await c.decided(c.ready(c.disputed()), 'refund');
    const mine = eq(schema.caseDecisions.caseId, d.id);
    await expect(c.db().update(schema.caseDecisions).set({ reason: 'Another' }).where(mine)).rejects.toThrow();
    await expect(c.db().update(schema.caseDecisions).set({ outcome: 'release', refundAmount: null }).where(mine)).rejects.toThrow();
    await expect(c.db().delete(schema.caseDecisions).where(mine)).rejects.toThrow();
    expect((await c.db().execute(sql`SELECT 1 FROM ops.case_decisions WHERE case_id = ${d.id}`)).rows).toHaveLength(1);
  });
  it('[FR-14.4] a request sent again gives the same answer and moves the money once', async () => {
    const d = await c.ready(c.disputed());
    await c.s().jobs.resume(); await c.drain(); // earlier tests' unfinished refunds
    const [before, key] = [c.moves().length, crypto.randomUUID()];
    const [a, b] = [await ok(c.decide(d, 'refund', d.ngozi, { key })), await ok(c.decide(d, 'refund', d.ngozi, { key }))];
    expect(b).toEqual(a);
    expect((await c.decide(d, 'refund')).code).toBe('STATE_CHANGED');
    await c.drain(); await c.drain(); await c.s().jobs.resume(); await c.drain(); await c.bankRefunds();
    expect(c.moves(before).filter((x) => x === 'refund')).toHaveLength(1);
    expect(await c.refunds(d.r.dealId)).toHaveLength(1);
  });
});

describe('a second person', () => {
  it('[FR-14.6][R27] is needed above ₦5,000,000, and not at it', async () => {
    const [at, above] = [await c.ready(c.disputed(c.funded(c.costing(5_000_000)))), await c.ready(c.disputed(c.funded(c.costing(5_000_000, 1))))];
    expect([(await c.row(at.id)).heldAmount, (await c.row(above.id)).heldAmount]).toEqual([500_000_000, 500_000_001]);
    expect((await ok(c.decide(at, 'refund'))).approval).toBe('not_required');
    expect((await ok(c.decide(above, 'refund'))).approval).toBe('pending');
  });
  it('[FR-14.6][T21][R3] is always needed to release without both confirmations', async () => {
    for (const d of [await c.ready(c.disputed()), await c.ready(c.unconfirmed('renter'))]) expect((await ok(c.decide(d, 'release'))).approval).toBe('pending');
  });
  it('[FR-14.6][R3][T32] isn’t needed for a small release that both have confirmed', async () => {
    const d = await c.unconfirmed('renter');
    await ok(c.say(d.id, d.r.owner, 'There was damage.'));
    await ok(c.confirm(d.r, 'owner'));
    await c.ready(d);
    expect(await ok(c.decide(d, 'release'))).toMatchObject({ approval: 'not_required', case: { status: 'decided' } });
  });
  it('[FR-14.6][R27][ERR ROLE_NOT_ALLOWED] can’t be the one who decided', async () => {
    const d = await c.ready(c.disputed());
    const made = await ok(c.decide(d, 'release', d.lead));
    for (const what of ['approve', 'reject']) expect((await checks(what, made.id, d.lead, { reason: 'x' })).code).toBe('ROLE_NOT_ALLOWED');
    expect((await checks('approve', made.id, d.ngozi)).code).toBe('ROLE_NOT_ALLOWED'); // a reviewer isn't a lead
    await ok(checks('approve', made.id, await c.leader()));
  });
  it('[FR-14.6][R3] until they approve, nothing moves, the case blocks, and nobody outside is told', async () => {
    const d = await c.ready(c.disputed());
    const before = c.moves().length;
    await ok(c.decide(d, 'release'));
    expect(await h.ctx.db.tx((tx) => h.ctx.ports.cases.blocksRelease(d.r.dealId, tx))).toBe(true);
    await c.drain(); await c.jobs();
    expect([c.moves(before), await c.held(d.r.dealId), (await c.events('case.decided', d.id)).length]).toEqual([[], 250_000_000, 0]);
    expect(await c.page(d.id, d.r.renter)).toMatchObject({ decision: null, status: 'ready_to_decide' });
    expect(await c.desk(d.id, d.ngozi)).toMatchObject({ can_decide: false, cannot_decide_because: 'awaiting_approval' });
    expect((await c.decide(d, 'refund')).code).toBe('STATE_CHANGED');
  });
  it('[FR-14.6] who says no gives a reason, and the case is decided again', async () => {
    const d = await c.ready(c.disputed());
    const made = await ok(c.decide(d, 'release'));
    expect((await checks('reject', made.id, d.lead)).code).toBe('VALIDATION_FAILED');
    await ok(checks('reject', made.id, d.lead, { reason: 'Read the second photo.' }));
    expect((await checks('approve', made.id, d.lead)).code).toBe('STATE_CHANGED');
    expect(await c.held(d.r.dealId)).toBe(250_000_000);
    await ok(c.decide(d, 'refund'));
    expect((await c.decisions(d.id)).map((x) => [x.outcome, x.approvalStatus])).toEqual([['release', 'rejected'], ['refund', 'not_required']]);
  });
});

describe('holding the money through the review window', () => {
  it('[FR-14.5][R4] moves nothing until the hold ends and a person says so', async () => {
    const d = await c.ready(c.disputed());
    await c.during('case.decision_hold_days', 7);
    const made = await ok(c.decide(d, 'refund'));
    const later = new Date(h.clock.now().getTime() + 7 * DAYS);
    expect(made).toMatchObject({ on_hold_until: { at: later.toISOString() }, case: { status: 'decided' } });
    await c.drain();
    expect([await c.status(d.r.dealId), await h.ctx.db.tx((tx) => h.ctx.ports.cases.blocksRelease(d.r.dealId, tx))]).toEqual(['DISPUTED', true]);
    expect((await checks('carry-out', made.id, d.ngozi)).code).toBe('STATE_CHANGED');
    h.clock.set(later);
    await c.jobs(); await c.drain();
    expect([(await c.row(d.id)).status, await c.held(d.r.dealId)]).toEqual(['decided', 250_000_000]);
    await ok(checks('carry-out', made.id, d.ngozi));
    expect((await checks('carry-out', made.id, d.ngozi)).code).toBe('STATE_CHANGED');
    await c.drain(); await c.bankRefunds(); await c.jobs();
    expect([await c.status(d.r.dealId), (await c.row(d.id)).status]).toEqual(['REFUNDED', 'closed']);
  });
});

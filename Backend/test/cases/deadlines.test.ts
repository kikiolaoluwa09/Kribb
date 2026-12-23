import { describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { HOURS } from '../clock.js';
import { useCases } from '../helpers/cases.js';

const c = useCases();
const { h, p, ok } = c;
/** Raised at this moment, by a renter whose deal was paid just before. */
const raisedAt = async (at: string) => { const r = await c.funded(c.directPayable()); h.clock.set(at); return c.disputed(r); };
const status = async (id: string, at: string) => { h.clock.set(at); await c.jobs(); return (await c.row(id)).status; };

describe('the case calendar', () => {
  it('[FR-14.2] raised on a Friday, replies are due on Tuesday and a decision the Friday after', async () => {
    const d = await raisedAt('2027-01-08T15:00:00Z');
    expect(await c.row(d.id)).toMatchObject({ replyDue: new Date('2027-01-12T15:00:00Z'), decideBy: new Date('2027-01-15T15:00:00Z') });
    expect(await status(d.id, '2027-01-12T14:59:59Z')).toBe('awaiting_reply');
    expect(await status(d.id, '2027-01-12T15:00:00Z')).toBe('ready_to_decide');
  });
  it('[FR-14.2] public holidays don’t count', async () => {
    const d = await raisedAt('2026-12-24T10:00:00Z'); // Thursday. Friday is Christmas Day
    const holidays = new Set((await c.db().select().from(schema.holidays)).map((x) => x.day));
    expect(holidays.has('2026-12-25')).toBe(true);
    const row = await c.row(d.id);
    for (const due of [row.replyDue!, row.decideBy!]) { expect(holidays.has(due.toISOString().slice(0, 10))).toBe(false); expect([0, 6]).not.toContain(due.getUTCDay()); }
    expect(row.replyDue).toEqual(new Date('2026-12-29T10:00:00Z'));
  });
  it('[FR-14.2] maintenance gives people the time back', async () => {
    const d = await raisedAt('2027-01-04T10:00:00Z');
    await c.windowed('2027-01-05T10:00:00Z', '2027-01-05T14:00:00Z');
    expect(await status(d.id, '2027-01-06T13:59:00Z')).toBe('awaiting_reply');
    expect(await status(d.id, '2027-01-06T14:00:00Z')).toBe('ready_to_decide');
  });
  it('[FR-14.2][R4] silence decides nothing', async () => {
    const d = await raisedAt('2027-01-04T10:00:00Z');
    expect(await status(d.id, '2027-04-01T10:00:00Z')).toBe('ready_to_decide');
    expect([await c.decisions(d.id), await c.status(d.r.dealId)]).toEqual([[], 'DISPUTED']);
  });
});

describe('the decision clock', () => {
  it('[FR-14.3] stopped twice, it gives back both stops and no more', async () => {
    const d = await c.ready(raisedAt('2027-01-04T10:00:00Z'));
    const start = (await c.row(d.id)).decideBy!.getTime();
    h.clock.set('2027-01-05T09:00:00Z');
    await ok(c.ask(d, d.r.owner, 1));
    h.clock.set('2027-01-05T12:00:00Z');
    await ok(c.ask(d, d.r.renter, 1)); // already stopped
    h.clock.set('2027-01-05T13:00:00Z');
    await ok(c.evidence(d.id, d.r.owner));
    expect((await c.row(d.id)).status).toBe('evidence_requested'); // the renter still has time
    h.clock.set('2027-01-05T15:00:00Z');
    await ok(c.evidence(d.id, d.r.renter));
    expect((await c.row(d.id)).decideBy!.getTime() - start).toBe(6 * HOURS);
    h.clock.set('2027-01-06T09:00:00Z');
    await ok(c.ask(d, d.r.owner, 1));
    // Nobody answers. It ends when the time ran out, however late the job is.
    expect(await status(d.id, '2027-01-07T20:00:00Z')).toBe('ready_to_decide');
    const row = await c.row(d.id);
    expect([row.decideBy!.getTime() - start, row.clockPausedAt]).toEqual([(6 + 24) * HOURS, null]);
    expect(((await c.page(d.id, d.r.owner)).requests_to_me as { state: string }[]).map((x) => x.state)).toEqual(['answered', 'lapsed']);
  });
  it('[FR-14.3] warns staff once, a day ahead, and not while it is stopped', async () => {
    const d = await c.ready(raisedAt('2027-01-04T10:00:00Z')); // decide by Monday 11 January, 10:00
    const warnings = () => c.events('case.decide_by_near', d.id);
    await status(d.id, '2027-01-10T09:59:00Z');
    expect(await warnings()).toHaveLength(0);
    await ok(c.ask(d, d.r.owner, 1));
    await status(d.id, '2027-01-10T10:01:00Z');
    expect(await warnings()).toHaveLength(0);
    await ok(c.evidence(d.id, d.r.owner));
    h.clock.set('2027-01-10T10:05:00Z');
    await c.jobs(); await c.jobs();
    const sent = await warnings();
    expect(sent.map((e) => [e.audience, (e.payload as { assignee_id: string }).assignee_id])).toEqual([[[], d.ngozi.id]]);
    h.clock.set('2027-01-12T10:00:00Z');
    await c.jobs();
    expect((await h.ctx.telemetry.casesOverdue.get()).values[0]!.value).toBe(1);
    expect((await ok(p.get('/v1/ops/cases', d.ngozi.token))).data[0]).toMatchObject({ id: d.id, overdue: true });
  });
});

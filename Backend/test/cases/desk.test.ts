import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { useCases, type User } from '../helpers/cases.js';

const c = useCases();
const { h, p, ok } = c;
interface Page { data: { id: string; priority: boolean }[]; held_total: { amount: number }; next_cursor: string | null }
const queue = async (who: User, q = '') => (await ok(p.get(`/v1/ops/cases${q}`, who.token))) as Page;
const idsOf = (page: Page) => page.data.map((x) => x.id);

describe('the queue', () => {
  it('[FR-14.3] sorts by deadline, puts Landlord Pro first, and adds up the money held', async () => {
    const first = await c.disputed();
    h.clock.advance(3_600_000);
    const second = await c.disputed(c.funded(c.withAgentPayable()));
    const pro = await c.funded(c.directPayable());
    c.shop.give(pro.owner.id, 'fast_disputes');
    const third = (await ok(c.raise(pro))).id;
    await c.db().update(schema.cases).set({ decideBy: new Date('2027-01-10T00:00:00Z') }).where(eq(schema.cases.id, second.id));
    const page = await queue(first.ngozi);
    expect(idsOf(page)).toEqual([third, first.id, second.id]);
    expect(page.data[0]).toMatchObject({ priority: true, held: { amount: 250_000_000 } });
    expect(page.held_total.amount).toBe(250_000_000 * 2 + 278_800_000);
    const one = await queue(first.ngozi, '?limit=2');
    const rest = await queue(first.ngozi, `?limit=2&cursor=${one.next_cursor}`);
    expect([...idsOf(one), ...idsOf(rest)]).toEqual([third, first.id, second.id]);
    expect(one.held_total).toEqual(page.held_total);
  });
  it('[FR-14.3] can be narrowed', async () => {
    const d = await c.ready(c.disputed());
    const other = (await ok(c.raise(await c.funded(c.directPayable())))).id;
    expect(idsOf(await queue(d.ngozi, '?queue=mine'))).toEqual([d.id]);
    expect(idsOf(await queue(d.ngozi, '?queue=unassigned'))).toEqual([other]);
    expect(idsOf(await queue(d.ngozi, '?queue=ready'))).toEqual([d.id]);
    expect(idsOf(await queue(d.ngozi, '?queue=security'))).toEqual([]);
    await ok(c.decide(d, 'release'));
    expect(idsOf(await queue(d.lead, '?queue=awaiting_approval'))).toEqual([d.id]);
    expect(idsOf(await queue(d.lead, '?queue=ready'))).toEqual([]);
  });
  it('[FR-14.3][R16] staff who know someone in a case don’t see it, and can’t act on it', async () => {
    const d = await c.disputed();
    await c.db().insert(schema.staffRelations).values({ staffId: d.lead.id, userId: d.r.owner.id, createdAt: h.clock.now() });
    const page = await queue(d.lead);
    expect([idsOf(page), page.held_total.amount]).toEqual([[], 0]);
    for (const r of [await p.get(`/v1/ops/cases/${d.id}`, d.lead.token), await c.decide(d, 'refund', d.lead)]) expect([r.status, r.code]).toEqual([403, 'ROLE_NOT_ALLOWED']);
    const other = await c.leader();
    expect((await p.post(`/v1/ops/cases/${d.id}/assign`, { staff_id: d.lead.id }, other.token)).code).toBe('VALIDATION_FAILED');
  });
});

describe('working on a case', () => {
  it('[FR-14.3][FR-4.7] the page has what a decision needs, and opening it is recorded', async () => {
    const d = await c.ready(c.disputed(c.funded(c.withAgentPayable())));
    const media = await c.file(d.id, d.r.renter);
    await ok(c.evidence(d.id, d.r.renter, { files: [{ media_id: media }] }));
    await c.scanned();
    const page = await c.desk(d.id, d.ngozi);
    expect(page).toMatchObject({
      can_decide: true, cannot_decide_because: null, outcomes: ['release', 'refund'], held: { amount: 278_800_000 }, deal: { id: d.r.dealId, status: 'DISPUTED' },
      terms: { renter_total: { amount: 278_800_000 }, landlord_net: { amount: 246_400_000 }, agent_net: { amount: 24_000_000 }, kribb_total: { amount: 8_400_000 } }, listing: { version: expect.any(Number) },
    });
    expect(page.parties).toHaveLength(3);
    expect((page.history as { action: string }[]).map((x) => x.action)).toEqual(expect.arrayContaining(['case.opened', 'case.assigned', 'case.ready']));
    expect(page.chat.length).toBeGreaterThan(0);
    const seen = (await c.audits(d.id)).filter((a) => a.actorId === d.ngozi.id).map((a) => a.action);
    expect(seen).toEqual(expect.arrayContaining(['viewed:case.view', 'viewed:case.evidence']));
  });
  it('[FR-14.3] a reviewer who isn’t on the case can read it but not the chat, and can’t act', async () => {
    const d = await c.ready(c.disputed());
    const other = await c.reviewer();
    expect(await c.desk(d.id, other)).toMatchObject({ can_decide: false, cannot_decide_because: 'not_assigned', chat: null });
    expect((await c.decide(d, 'refund', other)).code).toBe('ROLE_NOT_ALLOWED');
    expect((await p.post(`/v1/ops/cases/${d.id}/messages`, { body: 'Hi' }, other.token)).code).toBe('ROLE_NOT_ALLOWED');
  });
  it('[FR-14.3] only someone who can review cases is given one', async () => {
    const d = await c.disputed();
    const finance = await c.finance();
    expect((await p.post(`/v1/ops/cases/${d.id}/assign`, { staff_id: finance.id }, d.lead.token)).code).toBe('VALIDATION_FAILED');
    expect((await p.post(`/v1/ops/cases/${d.id}/assign`, { staff_id: crypto.randomUUID() }, d.lead.token)).code).toBe('VALIDATION_FAILED');
  });
  it('[FR-14.3] a request for evidence tells only that person, stops the clock, and ends with their answer', async () => {
    const d = await c.ready(c.disputed());
    const before = (await c.row(d.id)).decideBy!;
    expect(await ok(c.ask(d, d.r.owner))).toMatchObject({ status: 'evidence_requested', clock_paused: true });
    const [event] = await c.events('case.evidence_requested', d.id);
    expect(event!.payload).toMatchObject({ case_id: d.id, deal_id: d.r.dealId });
    expect((await c.page(d.id, d.r.owner)).requests_to_me).toMatchObject([{ state: 'open', what: 'Send the tenancy agreement.' }]);
    expect((await c.page(d.id, d.r.renter)).requests_to_me).toEqual([]);
    expect((await c.decide(d, 'refund')).code).toBe('STATE_CHANGED');
    h.clock.advance(5 * 3_600_000);
    await ok(c.say(d.id, d.r.owner, 'Looking for it.')); // a message is not the document
    expect((await c.row(d.id)).status).toBe('evidence_requested');
    await ok(c.evidence(d.id, d.r.owner));
    expect(await c.row(d.id)).toMatchObject({ status: 'ready_to_decide', clockPausedAt: null, decideBy: new Date(before.getTime() + 5 * 3_600_000) });
  });
  it('[FR-14.3][ERR VALIDATION_FAILED] 1 to 3 working days, and only someone in the deal', async () => {
    const d = await c.disputed();
    for (const n of [0, 4]) expect((await c.ask(d, d.r.owner, n)).code).toBe('VALIDATION_FAILED');
    expect((await c.ask(d, await c.user('landlord'))).code).toBe('VALIDATION_FAILED');
  });
  it('[FR-14.4] what staff write reaches everyone, without a name', async () => {
    const d = await c.disputed();
    await ok(p.post(`/v1/ops/cases/${d.id}/messages`, { body: 'We are reading what you sent.' }, d.ngozi.token));
    const page = await c.page(d.id, d.r.owner);
    expect((page.messages as object[]).at(-1)).toMatchObject({ from: 'staff', body: 'We are reading what you sent.' });
    expect(JSON.stringify(page)).not.toContain(d.ngozi.id);
  });
});

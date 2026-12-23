import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { HOURS } from '../clock.js';
import { PITCH, useRooms } from '../helpers/rooms.js';

const t = useRooms();
const { p, h } = t;
const accept = (id: string, token: string) => p.post(`/v1/applications/${id}/accept`, {}, token);

describe('finding a home to manage', () => {
  it('[FR-8.1][R10] shows homes in the agent’s areas first, counts other applicants, and gives no address or minimum', async () => {
    const agent = await t.verified();
    const area = await t.newArea();
    await t.db().insert(schema.agentAreas).values({ agentId: agent.id, areaId: area });
    const near = await t.seeking({ areaId: area, createdAt: new Date('2026-12-01T00:00:00Z') });
    const far = await t.seeking({ privateMinimum: 211_111_100 as never });
    await t.managed();
    await t.apply(await t.verified(), near.id);
    const first = await p.get('/v1/mandates/open?limit=1', agent.token);
    expect(first.body.data).toMatchObject([{ home: { id: near.id }, in_my_areas: true, other_applicants: 1, my_application: null }]);
    const rest = await p.get(`/v1/mandates/open?limit=50&cursor=${first.body.next_cursor}`, agent.token);
    const ids = (rest.body.data as { home: { id: string } }[]).map((x) => x.home.id);
    expect(ids).toContain(far.id);
    expect(ids).not.toContain(near.id);
    expect(JSON.stringify([first.body, rest.body])).not.toMatch(/Admiralty|2111111|agent_id/);
  });

  it('[FR-8.2] takes one application for each home, from verified agents, with contact details hidden', async () => {
    const home = await t.seeking();
    const plain = await t.user('agent');
    const url = `/v1/listings/${home.id}/applications`;
    expect(await p.post(url, { pitch: PITCH }, plain.token)).toMatchObject({ code: 'ROLE_NOT_ALLOWED', body: { error: { details: { needs: 'verified_agent' } } } });
    const agent = await t.verified();
    expect((await p.post(url, { pitch: 'x'.repeat(29) }, agent.token)).code).toBe('VALIDATION_FAILED');
    expect((await p.post(url, { pitch: 'x'.repeat(501) }, agent.token)).code).toBe('VALIDATION_FAILED');
    expect((await p.post(url, { pitch: `${PITCH} Call 0803 123 4567` }, agent.token)).status).toBe(201);
    expect((await p.post(url, { pitch: PITCH }, agent.token)).code).toBe('STATE_CHANGED');
    const seen = await p.get(url, home.owner.token);
    expect(seen.body.data).toMatchObject([{ status: 'applied', agent: { id: agent.id, verified_agent: true }, pitch: `${PITCH} Call 08•• ••• ••67` }]);
  });
});

describe('appointing', () => {
  it('[FR-8.3][FR-8.4] offers config’s commission for three months, and accepting ends the search politely', async () => {
    const home = await t.seeking();
    const [agent, other] = [await t.verified(), await t.verified()];
    const [mine, theirs] = [await t.apply(agent, home.id), await t.apply(other, home.id)];
    await t.ok(p.post(`/v1/applications/${mine}/shortlist`, {}, home.owner.token));
    const offer = await t.ok(p.post(`/v1/applications/${mine}/appoint`, { edit_scope: ['photos'] }, home.owner.token));
    expect(offer).toMatchObject({ status: 'offered', offer: { type: 'non_exclusive', starts_on: '2026-12-14', ends_on: '2027-03-14', commission_bps: 1000, commission_payer: 'renter', edit_scope: ['photos'], expires: { at: '2026-12-16T09:00:00.000Z' } } });
    // The client can't choose the commission.
    expect((await p.post(`/v1/listings/${home.id}/mandate/invite`, { agent_id: other.id, edit_scope: [], commission_bps: 1 }, home.owner.token)).code).toBe('VALIDATION_FAILED');
    const done = await accept(mine, agent.token);
    expect(done.body).toMatchObject({ application: { status: 'accepted' }, mandate: { status: 'active', agent_id: agent.id, edit_scope: ['photos'] } });
    expect(await t.row(home.id)).toMatchObject({ agentId: agent.id, agentCommissionBps: 1000 });
    expect((await t.application(theirs)).status).toBe('not_chosen');
    const [told] = await t.events('mandate.not_chosen', home.id);
    expect(told).toMatchObject({ audience: [other.id], payload: { application_id: theirs } });
    expect((await accept(theirs, other.token)).code).toBe('STATE_CHANGED');
  });

  it('[FR-8.4] puts a home that was approved and waiting live, whether an agent takes it or the landlord does', async () => {
    const waiting = { status: 'in_review', publishedAt: null };
    const managed = await t.managed(waiting);
    expect(await t.row(managed.id)).toMatchObject({ status: 'live', agentId: managed.agent.id });
    const own = await t.seeking(waiting);
    const applicant = await t.apply(await t.verified(), own.id);
    expect((await p.post(`/v1/listings/${own.id}/let-myself`, {}, own.owner.token)).body).toEqual({ id: own.id, live: true });
    expect(await t.row(own.id)).toMatchObject({ status: 'live', showingMode: 'direct', agentId: null });
    expect((await t.application(applicant)).status).toBe('not_chosen');
    expect((await p.post(`/v1/listings/${managed.id}/let-myself`, {}, managed.owner.token)).code).toBe('STATE_CHANGED');
  });

  it('[FR-8.4][ERR MANDATE_OFFER_LAPSED] an offer lapses after 48 hours, before the job as well as after it, and can be repeated', async () => {
    const [home, agent] = [await t.seeking(), await t.verified()];
    const id = await t.offered(agent, home);
    const at = h.clock.now();
    h.clock.advance(48 * HOURS);
    expect((await accept(id, agent.token)).code).toBe('MANDATE_OFFER_LAPSED');
    await t.room().mandates.lapseOffers();
    expect((await t.application(id)).status).toBe('lapsed');
    expect((await accept(id, agent.token)).code).toBe('MANDATE_OFFER_LAPSED');
    await t.ok(p.post(`/v1/listings/${home.id}/mandate/invite`, { agent_id: agent.id, edit_scope: [] }, home.owner.token));
    expect((await accept(id, agent.token)).status).toBe(200);
    h.clock.set(at);
  });

  it('[E8][FR-8.2] a badge that lapses stops new mandates, not the one that is running', async () => {
    const { agent, ...home } = await t.managed();
    const next = await t.seeking();
    const id = await t.offered(agent, next);
    await t.db().update(schema.verificationChecks).set({ status: 'expired' }).where(eq(schema.verificationChecks.subjectId, agent.id));
    expect((await accept(id, agent.token)).code).toBe('ROLE_NOT_ALLOWED');
    expect((await h.ctx.ports.mandates.active(home.id))?.agentId).toBe(agent.id);
    expect((await p.get(`/v1/listings/${home.id}`, agent.token)).status).toBe(200);
  });

  it('[R11][FR-8.4] when two agents accept at once, one gets the home', async () => {
    const home = await t.seeking();
    const agents = [await t.verified(), await t.verified()];
    const ids = [await t.offered(agents[0]!, home), await t.offered(agents[1]!, home)];
    const answers = await Promise.all(ids.map((id, i) => accept(id, agents[i]!.token)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(await t.db().select().from(schema.mandates).where(eq(schema.mandates.listingId, home.id))).toHaveLength(1);
  });
});

describe('running and ending', () => {
  it('[E26][FR-8.5][ERR MANDATE_SCOPE] an agent edits only what the mandate allows', async () => {
    const home = await t.managed();
    expect((await t.patch(home.agent.token, home.id, { description: 'Freshly painted.' })).status).toBe(200);
    expect((await t.patch(home.agent.token, home.id, { features: ['water'] })).code).toBe('MANDATE_SCOPE');
    expect((await t.patch(home.agent.token, home.id, { annual_rent: 100_000_000 })).code).toBe('MANDATE_SCOPE');
  });

  it('[FR-8.6] ending it takes the agent off the home at once, and another can be found', async () => {
    const home = await t.managed();
    expect((await p.post(`/v1/mandates/${home.mandateId}/end`, { reason: 'Selling' }, home.owner.token)).body.status).toBe('ended');
    expect((await p.get(`/v1/listings/${home.id}`, home.agent.token)).code).toBe('MANDATE_SCOPE');
    expect(await t.row(home.id)).toMatchObject({ status: 'live', agentId: null, agentCommissionBps: null });
    expect(await h.ctx.ports.mandates.active(home.id)).toBeNull();
    expect((await p.post(`/v1/mandates/${home.mandateId}/end`, {}, home.owner.token)).code).toBe('STATE_CHANGED');
    const next = await t.verified();
    expect((await accept(await t.offered(next, home), next.token)).status).toBe(200);
  });

  it('[FR-8.6] expires after its last day, by date before the job runs, with a notice 7 days earlier', async () => {
    const at = h.clock.now();
    const home = await t.managed();
    expect((await p.post(`/v1/mandates/${home.mandateId}/extend`, { ends_on: '2027-01-14' }, home.owner.token)).code).toBe('VALIDATION_FAILED');
    await t.ok(p.post(`/v1/mandates/${home.mandateId}/extend`, { ends_on: '2027-04-10' }, home.owner.token));
    const mandates = () => t.room().mandates;
    h.clock.set('2027-04-02T23:10:00Z');
    await mandates().expireMandates();
    const notices = async () => (await t.events('mandate.expiring')).filter((e) => e.payload['mandate_id'] === home.mandateId);
    expect(await notices()).toHaveLength(1);
    await mandates().expireMandates();
    expect(await notices()).toHaveLength(1);
    h.clock.set('2027-04-10T22:59:00Z');
    expect(await h.ctx.ports.mandates.active(home.id)).not.toBeNull();
    h.clock.set('2027-04-10T23:00:00Z');
    expect(await h.ctx.ports.mandates.active(home.id)).toBeNull();
    expect((await p.get('/v1/me/mandates', home.agent.token)).body.data[0]).toMatchObject({ id: home.mandateId, status: 'expired' });
    await mandates().expireMandates();
    const [row] = await t.db().select().from(schema.mandates).where(eq(schema.mandates.id, home.mandateId));
    expect(row).toMatchObject({ status: 'expired', endedAt: new Date('2027-04-10T23:00:00Z') });
    expect(await t.row(home.id)).toMatchObject({ agentId: null });
    h.clock.set(at);
  });

  it('[FR-8.3] refuses an invitation to someone who isn’t a verified agent, or past the longest term', async () => {
    const home = await t.seeking();
    const invite = (body: object) => p.post(`/v1/listings/${home.id}/mandate/invite`, { edit_scope: [], ...body }, home.owner.token);
    for (const agent_id of [newId(), (await t.user('renter')).id, (await t.user('agent')).id]) expect((await invite({ agent_id })).code).toBe('VALIDATION_FAILED');
    const { id: agent_id } = await t.verified();
    for (const ends_on of ['2026-12-14', '2029-01-01']) expect((await invite({ agent_id, ends_on })).code).toBe('VALIDATION_FAILED');
  });
});

import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { bps, kobo } from '../../src/platform/money/index.js';
import { until } from '../helpers/harness.js';
import { useHomes } from '../helpers/homes.js';

const t = useHomes();
const { h, p } = t;
beforeEach(() => { h.clock.set('2026-12-14T09:00:00Z'); h.world.mandate = null; h.world.activeListings = []; h.world.openDeals = []; });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ops = (path: string, token: string, id: string, body: object = {}, version?: number) => p.post(`/v1/ops/listings/${id}/${path}`, body, token, version === undefined ? {} : { headers: { 'if-match': String(version) } });
const approve = async (token: string, id: string) => ops('approve', token, id, {}, (await t.row(id)).version);
const versions = (id: string) => t.db().select().from(schema.listingVersions).where(eq(schema.listingVersions.listingId, id)).orderBy(schema.listingVersions.version);
const act = (token: string, id: string, path: string) => p.post(`/v1/listings/${id}/${path}`, {}, token);
/** A complete listing waiting for review. */
const waiting = async (more: object = {}) => {
  const owner = await t.landlord();
  const id = await t.draft(owner.token, more);
  await t.complete(id);
  const r = await act(owner.token, id, 'submit');
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return { owner, id };
};
const live = async (set = {}) => { const owner = await t.landlord(); return { owner, id: await t.live(owner.id, set) }; };
const deal = (listingId: string, status: 'INQUIRY' | 'NEGOTIATING' | 'TERMS_PENDING_LANDLORD') => { h.world.openDeals.push({ id: newId(), listingId, renterId: newId(), status }); };
/** One in the database, for a hold to point at. */
const realDeal = async (landlordId: string, listingId: string) => (await h.make.deal('NEGOTIATING', { landlordId, listingId })).id;

describe('review', () => {
  it('[FR-3.6][FR-4.2] approval publishes a snapshot and starts 24 hours of early access', async () => {
    const { owner, id } = await waiting();
    const { token } = await t.staff();
    expect((await approve(token, id)).body).toMatchObject({ status: 'live', waiting_for_agent: false });
    const row = await t.row(id);
    expect(row).toMatchObject({ publishedAt: h.clock.now(), currentVersion: 1, checks: expect.arrayContaining(['ownership', 'utility_bill']) });
    expect(row.earlyAccessUntil!.getTime() - row.publishedAt!.getTime()).toBe(DAY);
    const [v] = await versions(id);
    expect(v!.snapshot).toMatchObject({ annual_rent: 240_000_000, title: 'Bright flat near the park' });
    expect(JSON.stringify(v!.snapshot)).not.toMatch(/minimum|211111100|Admiralty|6\.4478/);
    expect((await t.events('listing.approved', id))[0]).toMatchObject({ audience: [owner.id], payload: { waiting_for_agent: false } });
    expect((await t.events('listing.published', id))[0]!.payload).toMatchObject({ version: 1 });
    expect(await t.audits(id)).toContain('listing.live');
  });
  it('[FR-3.6] won’t approve a version the reviewer hasn’t seen, or unchecked documents', async () => {
    const { owner, id } = await waiting();
    const { token } = await t.staff();
    const seen = (await t.row(id)).version;
    await t.patch(owner.token, id, { title: 'A completely different title' });
    expect((await ops('approve', token, id, {}, seen)).code).toBe('VERSION_CONFLICT');
    await t.db().update(schema.verificationChecks).set({ status: 'pending' }).where(and(eq(schema.verificationChecks.subjectId, id), eq(schema.verificationChecks.kind, 'ownership')));
    expect((await approve(token, id)).body.error.details.fields).toEqual({ 'documents.ownership': 'in_review' });
  });
  it('[FR-3.6] asks for changes, takes the listing back, and rejects for good', async () => {
    const { owner, id } = await waiting();
    const { token } = await t.staff();
    expect((await ops('request-changes', token, id, { reasons: ['photos_unclear'], note: 'The kitchen is dark.' })).body.status).toBe('changes_requested');
    expect((await t.get(owner.token, id)).body).toMatchObject({ review_reasons: ['photos_unclear'], review_note: 'The kitchen is dark.' });
    expect((await approve(token, id)).code).toBe('STATE_CHANGED');
    expect((await act(owner.token, id, 'submit')).body.status).toBe('in_review');
    expect((await ops('reject', token, id, { reason: 'duplicate' })).body.status).toBe('rejected');
    expect((await act(owner.token, id, 'submit')).code).toBe('STATE_CHANGED');
  });
  it('[A19] lists the most urgent first and marks what is late', async () => {
    const slow = await waiting();
    h.clock.advance(HOUR);
    const owner = await t.landlord();
    t.shop.give(owner.id, 'fast_listing_review');
    const fast = await t.draft(owner.token);
    await t.complete(fast);
    await act(owner.token, fast, 'submit');
    h.clock.advance(60 * HOUR);
    const { token } = await t.staff();
    const { data } = (await p.get('/v1/ops/listings/review-queue?limit=50', token)).body as { data: { id: string; overdue: boolean }[] };
    const mine = data.filter((x) => [slow.id, fast].includes(x.id));
    expect(mine.map((x) => [x.id, x.overdue])).toEqual([[fast, true], [slow.id, false]]);
  });
  it('[R9] the reviewer sees the address but not the private minimum, and it is recorded; drafts stay private', async () => {
    const { owner, id } = await waiting();
    const { token } = await t.staff();
    const r = await p.get(`/v1/ops/listings/${id}`, token);
    expect(r.body).toMatchObject({ address_line: '14 Admiralty Way', pin: { lat: 6.4478 }, documents: expect.arrayContaining([expect.objectContaining({ kind: 'ownership', state: 'approved' })]) });
    expect(r.body.documents[0].check_id).toBeTruthy();
    expect(JSON.stringify(r.body)).not.toMatch(/minimum|211111100/);
    expect(await t.audits(id)).toContain('viewed:listing.view_for_review');
    expect((await p.get(`/v1/ops/listings/${await t.draft(owner.token)}`, token)).code).toBe('NOT_FOUND');
  });
});

describe('waiting for an agent (G-13)', () => {
  it('stays in review once approved, and goes live when an agent is appointed', async () => {
    const { owner, id } = await waiting({ showing_mode: 'agent' });
    expect((await approve((await t.staff()).token, id)).body).toMatchObject({ status: 'in_review', waiting_for_agent: true });
    const go = () => h.ctx.db.tx((tx) => h.ctx.ports.listings.goLiveIfApproved(id, tx));
    expect(await go()).toBe(false);
    const agent = await t.user('agent');
    t.mandate(id, owner.id, agent.id);
    expect(await go()).toBe(true);
    expect(await go()).toBe(false);
    expect(await t.row(id)).toMatchObject({ status: 'live', agentId: agent.id, agentCommissionBps: 1000, agentCommissionPayer: 'renter' });
  });
  it('goes live when the landlord lets it directly instead', async () => {
    const { owner, id } = await waiting({ showing_mode: 'agent' });
    await approve((await t.staff()).token, id);
    expect((await t.patch(owner.token, id, { showing_mode: 'direct' })).body.status).toBe('live');
  });
  it('drops the agent’s terms when the mandate ends', async () => {
    const { owner, id } = await live();
    const m = t.mandate(id, owner.id, (await t.user('agent')).id, [], bps(500));
    const changed = () => h.ctx.db.tx((tx) => h.ctx.ports.listings.mandateChanged(id, tx));
    await changed();
    expect((await t.row(id)).agentCommissionBps).toBe(500);
    h.world.mandate = null;
    await changed();
    expect(await t.row(id)).toMatchObject({ agentId: null, agentCommissionBps: null, status: 'live' });
    expect(m.listingId).toBe(id);
  });
});

describe('edits to a live listing', () => {
  it('[FR-4.2] writes a new version for what renters see, and none when nothing changed', async () => {
    const { owner, id } = await live();
    expect((await t.patch(owner.token, id, { description: 'Now with a new kitchen.' })).body.status).toBe('live');
    expect((await versions(id)).map((v) => v.version)).toEqual([1, 2]);
    await t.patch(owner.token, id, { private_minimum: 200_000_000 });
    const all = await versions(id);
    expect(all).toHaveLength(2);
    expect(JSON.stringify(all)).not.toMatch(/200000000/);
    expect(await h.ctx.ports.listings.publishedVersion(id, h.clock.now())).toMatchObject({ version: 2 });
  });
  it('[FR-4.2] a new rent, address or document goes back to review, and early access isn’t given twice', async () => {
    const { owner, id } = await live();
    expect((await t.patch(owner.token, id, { annual_rent: 250_000_000 })).body).toMatchObject({ status: 'in_review', waiting_for_agent: false });
    const again = await approve((await t.staff()).token, id);
    expect(again.body.status).toBe('live');
    expect((await t.row(id)).earlyAccessUntil).toBeNull();
    expect((await t.patch(owner.token, id, { address_line: '20 Admiralty Way' })).body.status).toBe('in_review');
    const other = await live();
    const media_id = await t.send(other.owner.token, other.id, { kind: 'document', content_type: 'application/pdf' }, Buffer.from('%PDF-1.4'));
    await p.post(`/v1/listings/${other.id}/documents`, { kind: 'ownership', media_id }, other.owner.token);
    expect((await t.row(other.id)).status).toBe('in_review');
  });
  it('[R18] a held home keeps its rent and address', async () => {
    const { owner, id } = await live();
    const held = await realDeal(owner.id, id);
    await h.ctx.db.tx((tx) => h.ctx.ports.listings.hold(id, held, h.clock.now(), tx));
    expect((await t.patch(owner.token, id, { annual_rent: 250_000_000 })).code).toBe('STATE_CHANGED');
    expect((await t.patch(owner.token, id, { description: 'Freshly painted.' })).status).toBe(200);
  });
});

describe('agent edits', () => {
  it('[E26][FR-4.5][ERR MANDATE_SCOPE] keeps an agent to the fields in the mandate', async () => {
    const { owner, id } = await live();
    const agent = await t.user('agent');
    t.mandate(id, owner.id, agent.id, ['description']);
    for (const body of [{ annual_rent: 100_000_000 }, { features: [] }, { private_minimum: 100_000_000 }, { description: 'Fine.', title: 'Not fine' }]) expect(await t.patch(agent.token, id, body), JSON.stringify(body)).toMatchObject({ status: 403, code: 'MANDATE_SCOPE' });
    expect((await t.patch(agent.token, id, { description: 'Newly painted.' })).status).toBe(200);
    expect((await t.events('listing.edited_by_agent', id))[0]).toMatchObject({ audience: [owner.id], payload: { agent_id: agent.id, field: 'description' } });
    h.world.mandate = null;
    expect((await t.patch(agent.token, id, { description: 'After the mandate.' })).status).toBeGreaterThanOrEqual(400);
  });
  it('[FR-4.5] undoes the agent’s own latest change, unless someone has edited the field since', async () => {
    const { owner, id } = await live({ description: 'First.' });
    const agent = await t.user('agent');
    t.mandate(id, owner.id, agent.id);
    const edits = async () => (await t.get(agent.token, id)).body.undoable_edits as { id: string; field: string }[];
    const undo = (edit: string) => act(agent.token, id, `edits/${edit}/undo`);
    await t.patch(agent.token, id, { description: 'Second.' });
    h.clock.advance(1_000);
    await t.patch(agent.token, id, { description: 'Third.' });
    const [third] = await edits();
    expect((await undo(third!.id)).status).toBe(200);
    expect((await t.row(id)).description).toBe('Second.');
    expect((await undo(third!.id)).code).toBe('STATE_CHANGED');
    const [second] = await edits();
    h.clock.advance(1_000);
    await t.patch(owner.token, id, { description: 'The landlord’s own words.' });
    expect(await edits()).toEqual([]);
    expect((await undo(second!.id)).code).toBe('STATE_CHANGED');
    expect(await undo(newId())).toMatchObject({ code: 'NOT_FOUND' });
  });
  it('[R10] undo can’t bring back text holding what is now the address', async () => {
    const { owner, id } = await live({ description: 'Near 9 Palm Close.' });
    const agent = await t.user('agent');
    t.mandate(id, owner.id, agent.id);
    await t.patch(agent.token, id, { description: 'Quiet street.' });
    const edit = (await t.get(agent.token, id)).body.undoable_edits[0].id as string;
    await t.patch(owner.token, id, { address_line: '9 Palm Close' });
    expect((await act(agent.token, id, `edits/${edit}/undo`)).code).toBe('VALIDATION_FAILED');
    expect((await t.row(id)).description).toBe('Quiet street.');
  });
  it('[FR-4.5] undoes a removed photo', async () => {
    const { owner, id } = await live();
    const agent = await t.user('agent');
    t.mandate(id, owner.id, agent.id);
    await t.readyPhotos(id, 1);
    const photos = async () => ((await t.get(agent.token, id)).body.photos as { id: string }[]).map((x) => x.id).sort();
    const before = await photos();
    expect((await p.send('DELETE', `/v1/listings/${id}/media/${before[0]!}`, { token: agent.token })).status).toBe(204);
    expect(await photos()).toHaveLength(5);
    expect((await p.send('DELETE', `/v1/listings/${id}/media/${before[1]!}`, { token: agent.token })).code).toBe('PHOTOS_REQUIRED');
    await act(agent.token, id, `edits/${(await t.get(agent.token, id)).body.undoable_edits[0].id as string}/undo`);
    expect(await photos()).toEqual(before);
  });
});

describe('the live limit', () => {
  it('[FR-4.6][ERR LISTING_LIMIT_REACHED] two resumes at once can’t both take the last place', async () => {
    const owner = await t.landlord();
    const ids = [await t.live(owner.id), await t.live(owner.id)];
    for (const id of ids) await act(owner.token, id, 'pause');
    t.shop.limits.set(owner.id, 1);
    const r = await Promise.all(ids.map((id) => act(owner.token, id, 'resume')));
    expect(r.map((x) => x.status).sort()).toEqual([200, 422]);
    expect(r.find((x) => x.status === 422)!.body.error).toMatchObject({ code: 'LISTING_LIMIT_REACHED', details: { limit: 1, plan: 'test_plan' } });
  });
  it('[FR-4.6] approval with a full plan leaves the home paused until there is room (G-69)', async () => {
    const { owner, id } = await waiting();
    const first = await t.live(owner.id);
    t.shop.limits.set(owner.id, 1);
    expect((await approve((await t.staff()).token, id)).body).toMatchObject({ status: 'paused', pause_reason: 'plan_limit' });
    await act(owner.token, first, 'pause');
    expect((await act(owner.token, id, 'resume')).body.status).toBe('live');
    expect((await t.row(id)).earlyAccessUntil).not.toBeNull(); // its first time live
  });
  it('[FR-4.6] picks which homes use the plan’s places', async () => {
    const owner = await t.landlord();
    const [a, b] = [await t.live(owner.id), await t.live(owner.id)];
    t.shop.limits.set(owner.id, 1);
    const pick = (ids: string[]) => p.post('/v1/me/listings/active-set', { listing_ids: ids }, owner.token);
    expect((await pick([a, b])).code).toBe('LISTING_LIMIT_REACHED');
    expect((await pick([b])).status).toBe(200);
    expect([(await t.row(a)).pauseReason, (await t.row(b)).status]).toEqual(['plan_limit', 'live']);
    expect((await pick([a])).status).toBe(200);
    expect([(await t.row(a)).status, (await t.row(b)).pauseReason]).toEqual(['live', 'plan_limit']);
    deal(a, 'INQUIRY');
    expect((await pick([b])).code).toBe('VALIDATION_FAILED');
  });
  it('[E15] a smaller plan pauses the newest homes, except one in a deal, and a bigger one brings them back', async () => {
    const owner = await t.landlord();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) { ids.push(await t.live(owner.id)); h.clock.advance(HOUR); }
    deal(ids[3]!, 'NEGOTIATING');
    const port = h.ctx.ports.listings;
    expect(await h.ctx.db.tx((tx) => port.pauseOverLimit(owner.id, 'landlord', 2, tx))).toEqual([ids[2], ids[1]]);
    expect(await port.liveCount(owner.id, 'landlord')).toBe(2);
    expect(await h.ctx.db.tx((tx) => port.resumePlanPaused(owner.id, 'landlord', 3, tx))).toEqual([ids[1]]);
    expect((await t.row(ids[2]!)).status).toBe('paused');
  });
});

describe('holding a home', () => {
  it('[R18][ERR LISTING_HELD] one deal at a time, and the listing comes back when it falls through', async () => {
    const { owner, id } = await live();
    const port = h.ctx.ports.listings;
    const [a, b] = [await realDeal(owner.id, id), await realDeal(owner.id, id)];
    const hold = (d: string) => h.ctx.db.tx((tx) => port.hold(id, d, h.clock.now(), tx)).then(() => 'held', (e: { code: string }) => e.code);
    expect((await Promise.all([hold(a), hold(b)])).sort()).toEqual(['LISTING_HELD', 'held']);
    const winner = (await t.row(id)).heldByDealId!;
    const loser = winner === a ? b : a;
    expect(await hold(winner)).toBe('held'); // a retry
    await h.ctx.db.tx((tx) => port.releaseHold(id, loser, tx));
    expect((await t.row(id)).status).toBe('on_hold');
    await h.ctx.db.tx((tx) => port.releaseHold(id, winner, tx));
    expect(await t.row(id)).toMatchObject({ status: 'live', heldByDealId: null });
    await hold(b);
    await expect(h.ctx.db.tx((tx) => port.markUnavailable(id, a, tx))).rejects.toMatchObject({ code: 'LISTING_HELD' });
    await h.ctx.db.tx((tx) => port.markUnavailable(id, b, tx));
    await h.ctx.db.tx((tx) => port.markLet(id, b, tx));
    await h.ctx.db.tx((tx) => port.markLet(id, b, tx));
    expect((await t.row(id)).status).toBe('let');
  });
  it('[R9] gives the private minimum to its landlord alone', async () => {
    const { owner, id } = await live({ privateMinimum: kobo(200_000_000) });
    const ask = (viewer: Parameters<typeof h.ctx.ports.listings.privateMinimumFor>[0]) => h.ctx.ports.listings.privateMinimumFor(viewer, id);
    const as = (role: 'landlord' | 'agent' | 'renter', user: string) => ({ type: 'user' as const, id: user, role, sessionId: newId() });
    expect(await ask(as('landlord', owner.id) )).toBe(200_000_000);
    for (const [role, user] of [['landlord', newId()], ['agent', newId()], ['renter', newId()]] as const) expect(await ask(as(role, user))).toBeNull();
    expect(await ask({ type: 'staff', id: newId(), roles: ['admin'] } as never)).toBeNull();
  });
});

describe('pausing, archiving and staying current', () => {
  it('[FR-4.1][FR-4.7] pauses, resumes and archives, but not past an accepted offer', async () => {
    const { owner, id } = await live();
    expect((await act(owner.token, id, 'pause')).body).toMatchObject({ status: 'paused', pause_reason: 'owner' });
    expect((await act(owner.token, id, 'pause')).code).toBe('STATE_CHANGED');
    expect((await act(owner.token, id, 'resume')).body.status).toBe('live');
    const remove = () => p.send('DELETE', `/v1/listings/${id}`, { token: owner.token });
    deal(id, 'TERMS_PENDING_LANDLORD');
    expect((await remove()).code).toBe('STATE_CHANGED');
    h.world.openDeals = [];
    deal(id, 'NEGOTIATING');
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(204);
    expect((await t.events('listing.status_changed', id)).at(-1)!.payload).toMatchObject({ from: 'live', to: 'archived' });
  });
  it('[FR-4.3][A14] nudges on day 12, warns on day 14 and pauses on day 30', async () => {
    const { owner, id } = await live();
    const run = async (days: number) => { h.clock.set(new Date(Date.parse('2026-12-14T07:00:00Z') + days * DAY)); await t.services().jobs.freshness(); return t.row(id); };
    const stages = async () => (await t.events('listing.availability_check', id)).map((e) => e.payload['stage'] as string);
    expect((await run(11)).availabilityStage).toBeNull();
    expect((await run(12)).availabilityStage).toBe('nudged');
    await run(13);
    expect((await run(14)).availabilityStage).toBe('stale');
    expect(await stages()).toEqual(['nudged', 'stale']);
    expect((await run(29)).status).toBe('live');
    expect(await run(30)).toMatchObject({ status: 'paused', pauseReason: 'stale' });
    expect(await stages()).toEqual(['nudged', 'stale', 'paused']);
    expect((await act(owner.token, id, 'confirm-availability')).code).toBe('STATE_CHANGED');
    expect((await act(owner.token, id, 'resume')).body.status).toBe('live');
    expect((await run(41)).availabilityStage).toBeNull();
    await run(42);
    expect((await act(owner.token, id, 'confirm-availability')).status).toBe(200);
    expect((await run(53)).availabilityStage).toBeNull();
  });
});

describe('reports', () => {
  const report = async (id: string) => h.ctx.db.tx(async (tx) => t.services().review.report(tx, (await t.user('renter')).id, id, { reason: 'scam', details: 'He asked for cash.' }));
  it('[E21][FR-6.3] a reviewer pauses a reported home at once, and only a reviewer brings it back', async () => {
    const { owner, id } = await live();
    await report(id);
    const { token } = await t.staff();
    expect((await p.get('/v1/ops/listings/reports?limit=50', token)).body.data).toContainEqual(expect.objectContaining({ listing_id: id, reason: 'scam', details: 'He asked for cash.' }));
    expect((await ops('pause', token, id)).body).toMatchObject({ status: 'paused', pause_reason: 'report' });
    expect((await t.events('listing.status_changed', id)).at(-1)!.payload).toEqual({ listing_id: id, from: 'live', to: 'paused', reason: 'report' });
    expect((await act(owner.token, id, 'resume')).code).toBe('STATE_CHANGED');
    expect((await approve(token, id)).body.status).toBe('live');
  });
  it('[E21] a home held for a deal is flagged, and doesn’t come back live (G-71)', async () => {
    const { owner, id } = await live();
    const dealId = await realDeal(owner.id, id);
    await h.ctx.db.tx((tx) => h.ctx.ports.listings.hold(id, dealId, h.clock.now(), tx));
    const { token } = await t.staff();
    expect((await ops('pause', token, id)).body).toMatchObject({ status: 'on_hold', pause_reason: 'report' });
    expect((await t.events('listing.status_changed', id)).at(-1)!.payload).toMatchObject({ from: 'on_hold', to: 'on_hold', reason: 'report' });
    await h.ctx.db.tx((tx) => h.ctx.ports.listings.releaseHold(id, dealId, tx));
    expect(await t.row(id)).toMatchObject({ status: 'paused', pauseReason: 'report' });
  });
  it('dismisses reports that led nowhere', async () => {
    const { id } = await live();
    await report(id); await report(id);
    const { token } = await t.staff();
    expect((await ops('dismiss-reports', token, id)).body).toEqual({ dismissed: 2 });
    expect((await ops('dismiss-reports', token, id)).code).toBe('STATE_CHANGED');
    expect((await t.row(id)).status).toBe('live');
  });
});

describe('statistics', () => {
  it('[FR-4.4] counts each thing once, by Lagos day, and reads only the totals', async () => {
    const { owner, id } = await live();
    const { jobs } = t.services();
    const stats = async () => (await p.get(`/v1/listings/${id}/stats?period=7d`, owner.token)).body as { totals: object };
    h.clock.set('2026-12-14T22:30:00Z');
    for (const source of ['a', 'b', 'b']) await jobs.record('view', id, `${id}${source}`);
    h.clock.set('2026-12-14T23:30:00Z'); // already the 15th in Lagos
    await jobs.record('view', id, `${id}c`);
    deal(id, 'INQUIRY');
    const dealId = h.world.openDeals[0]!.id;
    for (const event of ['question_asked', 'inspection_requested', 'offer_made', 'offer_made', 'offer_accepted']) await jobs.dealMoved(dealId, event);
    expect((await stats()).totals).toEqual({ views: 0, saves: 0, enquiries: 0, offers: 0 });
    t.shop.boosted = [id];
    await Promise.all([jobs.rollup(), jobs.rollup()]);
    t.shop.boosted = [];
    expect(await stats()).toEqual({ from: '2026-12-09', totals: { views: 3, saves: 0, enquiries: 1, offers: 1 }, days: [
      { day: '2026-12-14', views: 2, saves: 0, enquiries: 0, offers: 0, boosted: true }, { day: '2026-12-15', views: 1, saves: 0, enquiries: 1, offers: 1, boosted: true },
    ] });
    h.clock.advance(8 * DAY);
    await jobs.rollup();
    await until(async () => (await t.db().select().from(schema.listingActivity).where(eq(schema.listingActivity.listingId, id))).length === 0);
    expect((await p.get(`/v1/listings/${id}/stats?period=30d`, owner.token)).body.totals.views).toBe(3);
  });
});

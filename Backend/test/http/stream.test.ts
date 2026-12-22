import { afterEach, describe, expect, it } from 'vitest';
import type { Role, Uuid } from '../../src/contracts/index.js';
import type { ErrorBody } from '../../src/platform/errors/index.js';
import { newId } from '../../src/platform/ids.js';
import { bps } from '../../src/platform/money/index.js';
import { bearer } from '../fakes/sessions.js';
import { until, useHarness } from '../helpers/harness.js';

const h = useHarness({ http: true, workers: true, heartbeatMs: 100 });
interface Received { id: string; event: string; data: Record<string, unknown> }
const open: AbortController[] = [];
afterEach(() => { for (const c of open.splice(0)) c.abort(); });

const connect = async (path: string, token: string, lastEventId?: string) => {
  const controller = new AbortController();
  open.push(controller);
  const res = await fetch(h.baseUrl + path, { headers: { ...bearer(token), ...(lastEventId ? { 'last-event-id': lastEventId } : {}) }, signal: controller.signal });
  const s = { status: res.status, type: res.headers.get('content-type'), events: [] as Received[], raw: '', closed: false, error: undefined as string | undefined };
  if (res.status !== 200) { s.error = ((await res.json()) as ErrorBody).error.code; return s; }
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) {
      s.raw += decoder.decode(chunk, { stream: true });
      s.events = s.raw.split('\n\n').slice(0, -1).filter((b) => b.startsWith('id:')).map((b) => {
        const f = Object.fromEntries(b.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
        return { id: f['id']!, event: f['event']!, data: JSON.parse(f['data']!) as Record<string, unknown> };
      });
    }
    s.closed = true;
  })().catch(() => { s.closed = true; });
  return s;
};
const say = (dealId: Uuid, audience: Uuid[]) => {
  const message_id = newId();
  return h.ctx.db.tx((tx) => h.ctx.emit(tx, { type: 'deal.message.created', aggregate: 'deal', aggregateId: dealId, dealId, audience, payload: { deal_id: dealId, message_id, kind: 'text', sender_id: null } })).then((id) => ({ id, message_id }));
};
const party = async () => {
  const d = await h.make.deal('NEGOTIATING');
  const everyone = [d.renterId, d.landlordId, d.agentId!];
  h.world.dealMandate = { id: newId(), listingId: d.listingId, agentId: d.agentId!, landlordId: d.landlordId, commissionBps: bps(1000), commissionPayer: 'renter', editScope: [], startsOn: '2026-12-01', endsOn: '2027-03-01' };
  return { ...d, everyone, token: (role: Role, sessionId = newId()) => h.sessions.user({ renter: d.renterId, landlord: d.landlordId, agent: d.agentId! }[role], role, 'active', sessionId) };
};

describe('GET /v1/deals/{id}/stream', () => {
  it('sends a live party their events, with a heartbeat', async () => {
    const d = await party();
    const s = await connect(`/v1/deals/${d.id}/stream`, d.token('renter'));
    expect([s.status, s.type]).toEqual([200, 'text/event-stream']);
    const sent = await say(d.id, d.everyone);
    await until(() => s.events.length === 1);
    expect(s.events[0]).toEqual({ id: sent.id, event: 'deal.message.created', data: { deal_id: d.id, message_id: sent.message_id, kind: 'text', sender_id: null } });
    await until(() => s.raw.includes(': heartbeat'));
  });
  it('[ERR UNAUTHENTICATED][ERR ROLE_NOT_ALLOWED][ERR NOT_A_PARTY][ERR VALIDATION_FAILED] refuses everyone else', async () => {
    const d = await party();
    const path = `/v1/deals/${d.id}/stream`;
    expect((await connect(path, 'bad')).error).toBe('UNAUTHENTICATED');
    expect((await connect(path, h.sessions.staff(newId(), ['admin']))).error).toBe('ROLE_NOT_ALLOWED');
    expect((await connect(path, h.sessions.user(await h.make.user('renter'), 'renter'))).error).toBe('NOT_A_PARTY');
    expect((await connect(path, h.sessions.user(d.renterId, 'landlord'))).error).toBe('NOT_A_PARTY'); // right person, wrong role
    expect((await connect('/v1/deals/not-a-uuid/stream', d.token('renter'))).error).toBe('VALIDATION_FAILED');
    expect((await connect(path, d.token('renter'), 'not-a-number')).error).toBe('VALIDATION_FAILED');
  });
  it('[R10] cuts off a removed participant before the next event', async () => {
    const d = await party();
    const [agent, renter] = [await connect(`/v1/deals/${d.id}/stream`, d.token('agent')), await connect(`/v1/deals/${d.id}/stream`, d.token('renter'))];
    await say(d.id, d.everyone);
    await until(() => agent.events.length === 1 && renter.events.length === 1);
    await h.make.endAccess(d.id, d.agentId!);
    await say(d.id, d.everyone); // even though the event still names them
    await until(() => agent.closed && renter.events.length === 2);
    expect(agent.events).toHaveLength(1);
    expect((await connect(`/v1/deals/${d.id}/stream`, d.token('agent'))).error).toBe('NOT_A_PARTY');
  });
  it('an agent without a mandate for the deal is not let in', async () => {
    const d = await party();
    h.world.dealMandate = null;
    expect((await connect(`/v1/deals/${d.id}/stream`, d.token('agent'))).error).toBe('NOT_A_PARTY');
  });
  it('[ERR UNAUTHENTICATED] closes when the session is revoked', async () => {
    const d = await party();
    const sessionId = newId();
    const s = await connect(`/v1/deals/${d.id}/stream`, d.token('landlord', sessionId));
    h.sessions.revoke(sessionId);
    await say(d.id, d.everyone);
    await until(() => s.closed);
    expect(s.events).toEqual([]);
  });
});

describe('GET /v1/stream', () => {
  it('sends only the user’s own events, and only fields their role may see', async () => {
    const [renter, landlord] = [await h.make.user('renter'), await h.make.user('landlord')];
    const [r, l] = [await connect('/v1/stream', h.sessions.user(renter, 'renter')), await connect('/v1/stream', h.sessions.user(landlord, 'landlord'))];
    const ids = { refund_id: newId(), payment_id: newId() };
    await h.ctx.db.tx((tx) => h.ctx.emit(tx, { type: 'refund.requested', aggregate: 'refund', aggregateId: ids.refund_id, audience: [renter, landlord], payload: { deal_id: null, ...ids, amount: 5, reason: 'internal reason' } }));
    await h.ctx.db.tx((tx) => h.ctx.emit(tx, { type: 'user.badge_changed', aggregate: 'user', aggregateId: landlord, audience: [landlord], payload: { user_id: landlord, badge: 'verified', active: true } }));
    await until(() => r.events.length === 1 && l.events.length === 1);
    expect(r.events[0]!.data).toEqual({ deal_id: null, refund_id: ids.refund_id, amount: 5 });
    expect(l.events[0]!.event).toBe('user.badge_changed'); // not the refund, which only the renter may see
  });
  it('[ERR UNAUTHENTICATED][ERR ROLE_NOT_ALLOWED][ERR ACCOUNT_SUSPENDED] needs an active app session', async () => {
    expect((await connect('/v1/stream', 'x')).error).toBe('UNAUTHENTICATED');
    expect((await connect('/v1/stream', h.sessions.staff(newId(), ['admin']))).error).toBe('ROLE_NOT_ALLOWED');
    expect((await connect('/v1/stream', h.sessions.user(newId(), 'renter', 'suspended'))).error).toBe('ACCOUNT_SUSPENDED');
  });
  it('replays what was missed from Last-Event-ID, then carries on live', async () => {
    const d = await party();
    const sent = [];
    for (let i = 0; i < 4; i++) sent.push(await say(d.id, d.everyone));
    const dispatched = async () => (await h.ctx.db.primary.query.domainEvents.findMany({ where: (t, { eq }) => eq(t.dealId, d.id) })).every((e) => e.dispatchedAt);
    await until(dispatched);
    const s = await connect('/v1/stream', d.token('renter'), sent[1]!.id);
    await until(() => s.events.length >= 2);
    const live = await say(d.id, d.everyone);
    await until(() => s.events.some((e) => e.id === live.id));
    const got = s.events.map((e) => e.id);
    expect(got.slice(-3)).toEqual([sent[2]!.id, sent[3]!.id, live.id]);
    expect(new Set(got).size).toBe(got.length);
  });
  it('replays an event that was numbered earlier but sent later, and nothing older than 24 hours', async () => {
    const d = await party();
    const [early, late] = [await say(d.id, d.everyone), await say(d.id, d.everyone)];
    await until(async () => (await h.ctx.db.primary.query.domainEvents.findMany({ where: (t, { eq }) => eq(t.dealId, d.id) })).every((e) => e.dispatchedAt));
    // Its transaction committed after the client had already seen the higher number.
    const { schema } = await import('../../src/platform/db/index.js');
    const { eq } = await import('drizzle-orm');
    await h.ctx.db.primary.update(schema.domainEvents).set({ dispatchedAt: new Date(h.clock.now().getTime() + 5000) }).where(eq(schema.domainEvents.id, BigInt(early.id)));
    const s = await connect('/v1/stream', d.token('renter'), late.id);
    await until(() => s.events.length === 1);
    expect(s.events[0]!.id).toBe(early.id);
    h.clock.advance(25 * 3_600_000);
    const tomorrow = await connect('/v1/stream', d.token('renter'), '1');
    await until(() => tomorrow.raw.includes('heartbeat'));
    expect(tomorrow.events).toEqual([]);
    h.clock.set('2026-12-14T09:00:00Z');
  });
});

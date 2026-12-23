import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { beforeAll, describe, expect, it } from 'vitest';
import type { KribbModule } from '../../src/context.js';
import { createHttpApp } from '../../src/platform/http/app.js';
import { ProviderError } from '../../src/adapters/guard.js';
import { schema } from '../../src/platform/db/index.js';
import { ERROR_CODES, fail, type ErrorBody } from '../../src/platform/errors/index.js';
import { afterCursor, decodeCursor, pageOf, pageQuery, toPage } from '../../src/platform/http/pagination.js';
import { actorOf, assertVersion, idempotent, requireIfMatch, requireStepUp, uuidParam } from '../../src/platform/http/request.js';
import { newId } from '../../src/platform/ids.js';
import { q } from '../../src/platform/db/index.js';
import { BOOTSTRAP } from '../../src/platform/db/seed.js';
import { bearer } from '../fakes/sessions.js';
import { contractTests } from '../helpers/contract.js';
import { useHarness } from '../helpers/harness.js';

const throws: Record<string, () => Error> = {
  provider: () => new ProviderError('sms', 'unavailable', true), partner: () => new ProviderError('payment', 'timeout', true), partner_no: () => new ProviderError('payment', 'rejected', false),
  bug: () => new Error('column "phone" = 08000000099'),
};
/** A stand-in module that uses every convention the way prompts 01 to 12 will. */
const probe: KribbModule = {
  name: 'probe',
  register: () => undefined,
  routes(app, ctx) {
    const renter = { roles: ['renter'] } as const;
    app.post('/v1/probe/searches', {
      config: { access: renter, idempotent: true },
      schema: { body: z.strictObject({ name: z.string().max(40) }), response: { 201: z.object({ id: z.uuid(), name: z.string() }) } },
    }, (req, reply) => idempotent(ctx.idempotency, req, reply, async (tx) => {
      const id = newId();
      await q(tx).insert(schema.savedSearches).values({ id, userId: actorOf(req).id, name: req.body.name, criteria: {}, alertMode: 'daily' });
      return { status: 201, body: { id, name: req.body.name } };
    }));
    app.patch('/v1/probe/searches/:id', { config: { access: renter }, schema: { params: uuidParam, body: z.strictObject({ name: z.string() }), response: { 200: z.object({ ok: z.boolean() }) } } }, async (req) => {
      const [row] = await ctx.db.primary.select().from(schema.savedSearches).where(and(eq(schema.savedSearches.id, req.params.id), eq(schema.savedSearches.userId, actorOf(req).id)));
      if (!row) throw fail('NOT_FOUND');
      assertVersion(requireIfMatch(req), 3);
      return { ok: true, secret: 'dropped by the response schema' };
    });
    app.get('/v1/probe/searches', { config: { access: renter, rateLimit: 'search' }, schema: { querystring: pageQuery(['name', '-name']), response: { 200: pageOf(z.object({ id: z.uuid(), name: z.string() })) } } }, async (req) => {
      const { sort, cursor, limit } = req.query;
      const t = schema.savedSearches;
      const direction = sort === 'name' ? 'asc' : 'desc';
      const rows = await ctx.db.primary.query.savedSearches.findMany({ where: and(eq(t.userId, actorOf(req).id), afterCursor(decodeCursor(sort, cursor), t.name, t.id, direction)), orderBy: (x, o) => [o[direction](x.name), o[direction](x.id)], limit: limit + 1 });
      return toPage(rows, limit, sort, (r) => [r.name!, r.id], (r) => ({ id: r.id, name: r.name! }));
    });
    app.post('/v1/probe/sensitive', { config: { access: renter, idempotent: false }, preHandler: requireStepUp(ctx.ports.sessions) }, async () => ({}));
    app.get('/v1/probe/deals/:id', { config: { access: renter, rateLimit: 'payment_start' }, schema: { params: uuidParam } }, async () => ({}));
    app.get('/v1/probe/throw/:kind', { config: { access: renter }, schema: { params: z.object({ kind: z.string() }) } }, async (req) => { throw throws[req.params.kind]!(); });
    app.get('/v1/public/listings/:slug', { config: { access: 'public', rateLimit: 'public_preview' }, schema: { params: z.object({ slug: z.string() }) } }, async () => ({}));
    app.get('/v1/ops/probe', { config: { access: { staff: ['admin'] } } }, async () => ({}));
    app.post('/webhooks/probe', { config: { access: 'webhook' } }, async () => ({}));
  },
};
const h = useHarness({ http: true, modules: [probe] });
let renter: string;
let token: string;
beforeAll(async () => { renter = await h.make.user('renter'); token = h.sessions.user(renter, 'renter'); });
const get = (url: string, headers: Record<string, string> = {}) => h.app.inject({ method: 'GET', url, headers });
const err = (r: { json(): unknown }) => (r.json() as ErrorBody).error;
const fresh = async () => h.sessions.user(await h.make.user('renter'), 'renter');
const newKey = () => ({ 'idempotency-key': newId() });
const create = async (t: string, name = 'Lekki') => (await h.app.inject({ method: 'POST', url: '/v1/probe/searches', headers: { ...bearer(t), ...newKey() }, payload: { name } })).json<{ id: string }>();

contractTests(h, 'POST probe', {
  method: 'POST',
  happy: async () => ({ url: '/v1/probe/searches', token, body: { name: 'Lekki' }, status: 201 }),
  wrongRole: async () => ({ url: '/v1/probe/searches', token: h.sessions.user(newId(), 'agent'), body: { name: 'x' } }),
  invalid: async () => ({ url: '/v1/probe/searches', token, body: { name: 'x', extra: true } }),
  idempotent: { otherBody: { name: 'Ikoyi' } },
});
contractTests(h, 'PATCH probe', {
  method: 'PATCH',
  happy: async () => ({ url: `/v1/probe/searches/${(await create(token)).id}`, token, headers: { 'if-match': '"3"' }, body: { name: 'x' }, status: 200 }),
  wrongRole: async () => ({ url: `/v1/probe/searches/${newId()}`, token: h.sessions.user(newId(), 'landlord'), body: { name: 'x' } }),
  outsider: async () => ({ url: `/v1/probe/searches/${(await create(await fresh())).id}`, token, headers: { 'if-match': '"3"' }, body: { name: 'x' }, code: 'NOT_FOUND' }),
  invalid: async () => ({ url: '/v1/probe/searches/not-a-uuid', token, body: { name: 'x' } }),
});

describe('conventions', () => {
  it('[ERR VERSION_CONFLICT] checks If-Match', async () => {
    const { id } = await create(token);
    const patch = (headers: object) => h.app.inject({ method: 'PATCH', url: `/v1/probe/searches/${id}`, headers: { ...bearer(token), ...headers }, payload: { name: 'x' } });
    expect(err(await patch({ 'if-match': '"2"' }))).toMatchObject({ code: 'VERSION_CONFLICT', details: { current_version: 3 } });
    expect(err(await patch({})).code).toBe('VALIDATION_FAILED');
    expect((await patch({ 'if-match': 'W/"3"' })).json()).toEqual({ ok: true }); // and unlisted response fields are dropped
  });
  it('needs a UUID Idempotency-Key where a POST moves state', async () => {
    for (const headers of [{}, { 'idempotency-key': 'abc' }]) {
      const r = await h.app.inject({ method: 'POST', url: '/v1/probe/searches', headers: { ...bearer(token), ...headers }, payload: { name: 'x' } });
      expect(err(r).details).toEqual({ fields: { 'Idempotency-Key': 'required_uuid' } });
    }
  });
  it('two taps at the same moment create one record', async () => {
    const t = await fresh();
    const headers = { ...bearer(t), ...newKey() };
    const results = await Promise.all([1, 2, 3, 4].map(() => h.app.inject({ method: 'POST', url: '/v1/probe/searches', headers, payload: { name: 'one' } })));
    expect(new Set(results.map((r) => r.body)).size).toBe(1);
    expect((await get('/v1/probe/searches', bearer(t))).json<{ data: unknown[] }>().data).toHaveLength(1);
  });
  it('pages stay stable while rows are added', async () => {
    const t = await fresh();
    for (const n of ['b', 'd', 'f', 'h', 'j']) await create(t, n);
    const page = async (query: string) => (await get(`/v1/probe/searches?${query}`, bearer(t))).json<{ data: { name: string }[]; next_cursor: string | null }>();
    const first = await page('limit=2');
    await create(t, 'a');
    const second = await page(`limit=2&cursor=${first.next_cursor}`);
    const third = await page(`limit=2&cursor=${second.next_cursor}`);
    expect([first, second, third].map((p) => p.data.map((d) => d.name).join(''))).toEqual(['bd', 'fh', 'j']);
    expect(third.next_cursor).toBeNull();
    expect((await page('limit=1&sort=-name')).data[0]!.name).toBe('j');
    for (const bad of ['limit=51', 'limit=0', 'sort=created_at', 'cursor=zzz', `sort=-name&cursor=${first.next_cursor}`, 'unknown=1']) expect(err(await get(`/v1/probe/searches?${bad}`, bearer(t))).code, bad).toBe('VALIDATION_FAILED');
  });
  it('[ERR STEP_UP_REQUIRED] guards sensitive actions', async () => {
    const call = (headers: object) => h.app.inject({ method: 'POST', url: '/v1/probe/sensitive', headers: { ...bearer(token), ...headers } });
    expect(err(await call({})).code).toBe('STEP_UP_REQUIRED');
    expect(err(await call({ 'x-step-up-token': 'old' })).code).toBe('STEP_UP_REQUIRED');
    expect((await call({ 'x-step-up-token': 'fresh' })).statusCode).toBe(200);
  });
  it('[ERR UPGRADE_REQUIRED] turns away old app versions', async () => {
    for (const v of ['0.9.9', '0.10']) expect((await get('/v1/probe/searches', { ...bearer(token), 'x-app-version': v })).statusCode).toBe(426);
    expect((await get('/v1/probe/searches', { ...bearer(token), 'x-app-version': '1.0.0' })).statusCode).toBe(200);
    expect((await get('/v1/config', { 'x-app-version': '0.1.0' })).statusCode).toBe(200); // so the app can find out why
  });
  it('[ERR ACCOUNT_SUSPENDED] stops suspended accounts', async () => expect(err(await get('/v1/probe/searches', bearer(h.sessions.user(renter, 'renter', 'suspended')))).code).toBe('ACCOUNT_SUSPENDED'));
  it('[ERR ROLE_NOT_ALLOWED] keeps app and staff sessions apart', async () => {
    expect((await get('/v1/ops/probe', bearer(token))).statusCode).toBe(403);
    expect((await get('/v1/ops/probe', bearer(h.sessions.staff(newId(), ['support'])))).statusCode).toBe(403);
    expect((await get('/v1/ops/probe', bearer(h.sessions.staff(newId(), ['support', 'admin'])))).statusCode).toBe(200);
    expect((await get('/v1/probe/searches', bearer(h.sessions.staff(newId(), ['admin'])))).statusCode).toBe(403);
  });
});

describe('errors', () => {
  const thrown = async (kind: string) => { const r = await get(`/v1/probe/throw/${kind}`, bearer(token)); return [r.statusCode, err(r).code, r.body] as const; };
  it('[ERR PROVIDER_ERROR][ERR PARTNER_UNAVAILABLE][ERR INTERNAL] maps failures without leaking them', async () => {
    expect((await thrown('provider')).slice(0, 2)).toEqual([502, 'PROVIDER_ERROR']);
    expect((await thrown('partner')).slice(0, 2)).toEqual([503, 'PARTNER_UNAVAILABLE']);
    expect((await thrown('partner_no')).slice(0, 2)).toEqual([502, 'PROVIDER_ERROR']);
    const [status, code, body] = await thrown('bug');
    expect([status, code]).toEqual([500, 'INTERNAL']);
    expect(body).not.toMatch(/phone|0800/);
  });
  it('[ERR NOT_FOUND][ERR VALIDATION_FAILED] answer unknown routes and unreadable bodies in the same shape', async () => {
    const missing = await get('/v1/nope');
    expect(err(missing)).toMatchObject({ code: 'NOT_FOUND', request_id: missing.headers['x-request-id'] });
    const bad = await h.app.inject({ method: 'POST', url: '/v1/probe/searches', headers: { ...bearer(token), ...newKey(), 'content-type': 'application/json' }, payload: '{oops' });
    expect(err(bad).code).toBe('VALIDATION_FAILED');
  });
});

describe('rate limits', () => {
  it('[ERR RATE_LIMITED] limits each user separately', async () => {
    const [a, b] = [await fresh(), await fresh()];
    const statuses = (await Promise.all(Array.from({ length: 62 }, () => get('/v1/probe/searches', bearer(a))))).map((r) => r.statusCode);
    expect(statuses.filter((s) => s === 200)).toHaveLength(60);
    const refused = await get('/v1/probe/searches', bearer(a));
    expect(err(refused)).toMatchObject({ code: 'RATE_LIMITED', details: { retry_after: expect.any(Number) } });
    expect((await get('/v1/probe/searches', bearer(b))).statusCode).toBe(200);
  });
  it('[ERR RATE_LIMITED] counts per deal, whoever asks, and per IP where there is no session', async () => {
    const deal = newId();
    const all = await Promise.all(Array.from({ length: 6 }, async () => (await get(`/v1/probe/deals/${deal}`, bearer(await fresh()))).statusCode));
    expect(all.filter((s) => s === 429)).toHaveLength(1);
    const from = async (forwarded: string) => (await get('/v1/public/listings/x', { 'x-forwarded-for': forwarded })).statusCode;
    for (let i = 0; i < 60; i++) await from('9.9.9.9');
    expect(await from('9.9.9.9')).toBe(429);
    expect(await from('1.2.3.4, 9.9.9.9')).toBe(429); // the client can't choose its own address
    expect(await from('8.8.8.8')).toBe(200);
  });
});

describe('route checks at start-up', () => {
  const schemaBody = { body: z.object({ a: z.string() }) };
  const bad: [string, Parameters<typeof h.app.route>[0] | object][] = [
    ['config.access', { method: 'GET', url: '/v1/x' }],
    ['staff', { method: 'GET', url: '/v1/ops/x', config: { access: { roles: ['renter'] } } }],
    ['staff', { method: 'GET', url: '/v1/x', config: { access: { staff: ['admin'] } } }],
    ['no session', { method: 'GET', url: '/v1/x', config: { access: 'public' } }],
    ['idempotent', { method: 'POST', url: '/v1/x', config: { access: { roles: ['renter'] } } }],
    ['path parameters', { method: 'GET', url: '/v1/x/:id', config: { access: { roles: ['renter'] } } }],
    ['strictObject', { method: 'POST', url: '/v1/x', config: { access: { roles: ['renter'] }, idempotent: false }, schema: schemaBody }],
    ['/webhooks/', { method: 'POST', url: '/v1/x', config: { access: 'webhook' } }],
  ];
  for (const [message, route] of bad) {
    it(`[R20] refuses a route that breaks the rules: ${message} (${JSON.stringify((route as { config?: object }).config ?? {})})`, async () => {
      const app = await createHttpApp(h.ctx);
      expect(() => app.route({ handler: async () => ({}), ...route } as never)).toThrow(message);
    });
  }
});

describe('system endpoints', () => {
  it('GET /v1/health says what works, without a session', async () => {
    const r = await get('/v1/health');
    expect([r.statusCode, r.json()]).toEqual([200, { status: 'ok', version: 'dev', checks: { db: 'ok', redis: 'ok', partner: 'ok' } }]);
  });
  it('GET /v1/config shows public settings and hides disabled plans (G-28)', async () => {
    const r = await get('/v1/config');
    expect(r.json()).toEqual({ flags: {}, prices: [], limits: { min_photos: 5, offer_floor_bps: 7500, pay_by_hours: 36, early_access_hours: 24 }, listing_features: expect.arrayContaining([{ code: 'parking', label: 'Parking' }]), terms_versions: { terms: '2026-01', privacy: '2026-01' }, min_app_version: '1.0.0', system: { status: 'ok', until: null }, degraded_features: [] });
    await h.ctx.db.primary.insert(schema.configValues).values({ key: 'plans.catalogue', value: [{ code: 'test_plan', family: 'landlord', enabled: true, prices: [{ length_days: 30, amount: 100_000 }], limits: { live_listings: null, boosts_per_30d: 1, refresh_slots: 0, seats: 0 } }], effectiveFrom: h.clock.now(), setBy: BOOTSTRAP, approvedBy: BOOTSTRAP });
    await h.ctx.config.refresh();
    expect((await get('/v1/config')).json<{ prices: unknown }>().prices).toEqual([{ product: 'test_plan', family: 'landlord', options: [{ length_days: 30, price: { amount: 100_000, currency: 'NGN', display: '₦1,000' } }], limits: { live_listings: null, boosts_per_30d: 1, refresh_slots: 0, seats: 0 } }]);
  });
  it('GET /v1/openapi.json describes every route in OpenAPI 3.1', async () => {
    const doc = (await get('/v1/openapi.json')).json<{ openapi: string; paths: Record<string, Record<string, { security?: unknown; responses: object }>> }>();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(['/v1/health', '/v1/config', '/v1/openapi.json', '/v1/stream', '/v1/deals/{id}/stream']));
    expect(doc.paths['/v1/stream']!['get']!.security).toEqual([{ session: [] }]);
    expect(Object.keys(doc.paths['/v1/stream']!['get']!.responses)).toEqual(expect.arrayContaining(['4XX', '5XX']));
    expect(ERROR_CODES).toHaveLength(39);
  });
  it('[ERR MAINTENANCE] maintenance stops the app’s calls but not health, config, staff or webhooks', async () => {
    const until = new Date('2026-12-14T11:00:00Z');
    const id = newId();
    const set = async (status: string) => {
      await h.ctx.db.primary.insert(schema.systemWindows).values({ id, status, startsAt: h.clock.now(), plannedUntil: until, reason: 'x' }).onConflictDoUpdate({ target: schema.systemWindows.id, set: { status } });
      await new Promise((r) => setTimeout(r, 3_100)); // the state is cached for 3 seconds
    };
    const write = () => h.app.inject({ method: 'POST', url: '/v1/probe/searches', headers: { ...bearer(token), ...newKey() }, payload: { name: 'x' } });
    await set('maintenance');
    expect(err(await get('/v1/probe/searches', bearer(token)))).toMatchObject({ code: 'MAINTENANCE', details: { until: until.toISOString() } });
    for (const url of ['/v1/health', '/v1/config']) expect((await get(url)).statusCode).toBe(200);
    expect((await get('/v1/ops/probe', bearer(h.sessions.staff(newId(), ['admin'])))).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'POST', url: '/webhooks/probe' })).statusCode).toBe(200);
    await set('read_only');
    expect((await get('/v1/probe/searches', bearer(token))).statusCode).toBe(200);
    expect(err(await write()).code).toBe('MAINTENANCE');
    await h.ctx.db.primary.delete(schema.systemWindows);
  });
});

import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { authModule } from '../../src/modules/auth/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { kobo } from '../../src/platform/money/index.js';
import { incomingKey } from '../../src/platform/uploads/index.js';
import { contractTests } from '../helpers/contract.js';
import { until, useHarness } from '../helpers/harness.js';
import { newPhone, people } from '../helpers/people.js';

const h = useHarness({ http: true, workers: true, modules: [authModule], realSessions: true, env: { PUBLIC_MEDIA_URL: 'https://media.example.com' } });
const p = people(h);
const areaIds = async (n: number) => (await h.ctx.db.primary.select({ id: schema.areas.id }).from(schema.areas).limit(n)).map((a) => a.id);
const patch = (url: string, body: unknown, token: string) => p.send('PATCH', url, { body, token });
const put = (url: string, body: unknown, token: string) => p.send('PUT', url, { body, token });
const token = async (role: 'renter' | 'landlord' | 'agent' = 'renter') => (await p.person(role)).token;

describe('my profile', () => {
  it('[R13] shows my details with the number masked', async () => {
    const x = await p.person(['landlord', 'renter']);
    const { body } = await p.get('/v1/me', x.token);
    expect(body).toMatchObject({ id: x.id, first_name: 'Chidi', roles: ['landlord', 'renter'], active_role: 'landlord', verified_agent: false, terms: { current: true } });
    expect(JSON.stringify(body)).not.toContain(x.phone.slice(4, 11));
    expect(body.phone_masked).toContain(x.phone.slice(-2));
  });
  it('a suspended person can read their profile and nothing else changes', async () => {
    const x = await p.person();
    await h.ctx.db.primary.update(schema.users).set({ status: 'suspended' }).where(eq(schema.users.id, x.id));
    expect((await p.get('/v1/me', x.token)).body.status).toBe('suspended');
    expect((await patch('/v1/me', { first_name: 'New' }, x.token)).code).toBe('ACCOUNT_SUSPENDED');
  });
  it('names are fixed while an identity check is in force', async () => {
    const x = await p.person();
    expect((await patch('/v1/me', { first_name: 'Emeka', email: 'emeka@example.com', show_first_name: false }, x.token)).body).toMatchObject({ first_name: 'Emeka', email: 'emeka@example.com', show_first_name: false });
    await p.checked(x.id, 'identity', { expiresAt: new Date(h.clock.now().getTime() + 1000) });
    expect((await patch('/v1/me', { last_name: 'Bello' }, x.token)).body.error.details).toEqual({ fields: { last_name: 'fixed_by_identity_check' } });
    expect((await patch('/v1/me', { last_name: 'Okafor', email: null }, x.token)).status).toBe(200);
    expect(await h.ctx.ports.identity.verifiedLegalName(x.id)).toBe('Emeka Okafor');
    h.clock.advance(1000);
    expect((await patch('/v1/me', { last_name: 'Bello' }, x.token)).status).toBe(200);
    expect(await h.ctx.ports.identity.verifiedLegalName(x.id)).toBeNull();
  });
  it('[FR-1.7] adds a role once and announces it', async () => {
    const x = await p.person();
    for (let i = 0; i < 2; i++) expect((await p.post('/v1/me/roles', { role: 'agent' }, x.token)).body).toEqual({ roles: ['renter', 'agent'] });
    expect((await p.events('user.role_added')).filter((e) => (e as { user_id?: string }).user_id === x.id)).toHaveLength(1);
    expect((await p.post('/v1/auth/switch-role', { role: 'agent' }, x.token)).status).toBe(200);
  });
  it('accepts only the current terms', async () => {
    const x = await p.person('renter', { termsVersion: '2020-01' });
    expect((await p.get('/v1/me', x.token)).body.terms.current).toBe(false);
    expect((await p.post('/v1/me/terms-acceptance', { terms_version: '2020-01', privacy_version: '2026-01' }, x.token)).code).toBe('VALIDATION_FAILED');
    expect((await p.post('/v1/me/terms-acceptance', { terms_version: '2026-01', privacy_version: '2026-01' }, x.token)).status).toBe(200);
    expect((await p.get('/v1/me', x.token)).body.terms.current).toBe(true);
  });
});

describe('devices', () => {
  it('a push token belongs to whoever registered it last, and forgetting a device signs it out', async () => {
    const [x, y] = [await p.person(), await p.person()];
    const register = (t: string, id: string) => p.post('/v1/me/devices', { id, platform: 'android', push_token: 'shared-push-token' }, t);
    expect((await register(x.token, x.device)).body.push_enabled).toBe(true);
    await register(y.token, y.device);
    const mine = (await p.get('/v1/me/devices', x.token)).body.data;
    expect(mine).toEqual([expect.objectContaining({ push_enabled: false })]);
    expect((await h.ctx.ports.identity.contactChannels(y.id)).pushTokens.map((t) => t.token)).toEqual(['shared-push-token']);
    expect((await p.send('DELETE', `/v1/me/devices/${mine[0].id}`, { token: y.token })).code).toBe('NOT_FOUND');
    expect((await p.send('DELETE', `/v1/me/devices/${mine[0].id}`, { token: x.token })).status).toBe(204);
    expect((await p.get('/v1/me', x.token)).code).toBe('UNAUTHENTICATED');
  });
});

describe('preferences, areas and hours', () => {
  it('saves what a renter is looking for', async () => {
    const t = await token();
    const ids = await areaIds(3);
    expect((await p.get('/v1/me/renter-preferences', t)).body).toMatchObject({ areas: [], share_with_agents: true });
    const saved = await put('/v1/me/renter-preferences', { area_ids: ids, budget_min: 100_000_000, budget_max: 250_000_000, bedrooms: [3, 2, 2], share_with_agents: false }, t);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({ bedrooms: [2, 3], budget_max: { amount: 250_000_000 }, share_with_agents: false });
    expect((saved.body.areas as { id: string }[]).map((a) => a.id)).toEqual(ids);
  });
  it('[ERR VALIDATION_FAILED] refuses unknown areas, a past date and an upside-down budget', async () => {
    const t = await token();
    const [a] = await areaIds(1);
    const bad = [{ area_ids: [newId()] }, { area_ids: [a, a] }, { area_ids: [] }, { area_ids: [a], move_in_from: '2020-01-01' }, { area_ids: [a], budget_min: 200, budget_max: 100 }];
    for (const body of bad) expect((await put('/v1/me/renter-preferences', body, t)).code, JSON.stringify(body)).toBe('VALIDATION_FAILED');
  });
  it('an agent works in one to six areas', async () => {
    const t = await token('agent');
    expect((await put('/v1/me/areas', { area_ids: await areaIds(6) }, t)).body.areas).toHaveLength(6);
    expect((await put('/v1/me/areas', { area_ids: await areaIds(2) }, t)).body.areas).toHaveLength(2);
    expect((await put('/v1/me/areas', { area_ids: Array.from({ length: 7 }, newId) }, t)).code).toBe('VALIDATION_FAILED');
  });
  it('landlords and agents set a weekly pattern', async () => {
    for (const role of ['landlord', 'agent'] as const) {
      const t = await token(role);
      expect((await p.get('/v1/me/inspection-hours', t)).body).toEqual({ gap_minutes: 30, hours: [] });
      const week = { gap_minutes: 45, hours: [{ weekday: 1, opens: '09:00', closes: '17:30' }, { weekday: 6, opens: '10:00', closes: '14:00' }] };
      expect((await put('/v1/me/inspection-hours', week, t)).body).toEqual(week);
      expect((await put('/v1/me/inspection-hours', { ...week, hours: [week.hours[0], week.hours[0]] }, t)).code).toBe('VALIDATION_FAILED');
      expect((await put('/v1/me/inspection-hours', { ...week, hours: [{ weekday: 1, opens: '17:00', closes: '09:00' }] }, t)).code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('agent page', () => {
  it('[R10] free text can’t carry contact details', async () => {
    const t = await token('agent');
    for (const about of ['Call 0803 000 0000', 'call +2348030000000', 'me@example.com', 'see www.example.com', 'x'.repeat(301)]) expect((await patch('/v1/me/agent-profile', { about }, t)).code, about).toBe('VALIDATION_FAILED');
    expect((await patch('/v1/me/agent-profile', { about: 'Ten years in Lekki.', years_letting: 10 }, t)).body).toMatchObject({ about: 'Ten years in Lekki.', years_letting: 10 });
  });
  it('a photo shows once it has been scanned and cleaned', async () => {
    const x = await p.person('agent');
    const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).jpeg().toBuffer();
    const ask = await p.post('/v1/me/agent-profile/photo-url', { content_type: 'image/jpeg', size: image.length }, x.token);
    expect(ask.status).toBe(201);
    expect((await patch('/v1/me/agent-profile', { photo_media_id: ask.body.media_id }, await token('agent'))).code).toBe('NOT_FOUND');
    h.storage.objects.set(incomingKey(ask.body.media_id), { body: image, contentType: 'image/jpeg' });
    expect((await patch('/v1/me/agent-profile', { photo_media_id: ask.body.media_id }, x.token)).body.photo_url).toBeNull();
    const photo = async () => (await p.get('/v1/me/agent-profile', x.token)).body.photo_url as string | null;
    await until(async () => (await photo()) !== null);
    expect(await photo()).toBe(`https://media.example.com/public/agent_photo/${ask.body.media_id}.jpg`);
    expect((await patch('/v1/me/agent-profile', { photo_media_id: null }, x.token)).body.photo_url).toBeNull();
  });
  it('[FR-16.4][FR-2.6][R13][R21] shows dated checks, live homes and rating, and nothing private', async () => {
    const agent = await p.person('agent', { email: 'agent@example.com' });
    const owner = await h.make.user('landlord');
    const listingId = await h.make.listing(owner);
    h.world.activeListings = [listingId];
    h.world.listing = { id: listingId, ownerId: owner, status: 'live', showingMode: 'agent', annualRent: kobo(1), cautionDeposit: kobo(1), openToOffers: true, earlyAccessUntil: null, currentVersion: 1, title: 'Two-bed flat', areaName: 'Lekki Phase 1' };
    const viewer = await token();
    const page = async () => (await p.get(`/v1/agents/${agent.id}`, viewer)).body as { verified_agent: boolean; checks: { label: string }[]; homes: unknown[] };
    await p.checked(agent.id, 'identity');
    expect((await page()).verified_agent).toBe(false);
    await p.checked(agent.id, 'lasrera', { expiresAt: new Date(h.clock.now().getTime() + 60_000) });
    const shown = await page();
    expect(shown).toMatchObject({ verified_agent: true, homes: [{ id: listingId, title: 'Two-bed flat', area_name: 'Lekki Phase 1' }], rating: { count: 0 } });
    expect(shown.checks.map((c) => c.label)).toContain('LASRERA licence checked on 14 Dec 2026');
    const text = JSON.stringify(shown);
    for (const secret of [agent.phone.slice(4), 'agent@example.com', 'method', 'Example Close', 'phone_masked']) expect(text).not.toContain(secret);
    for (const c of shown.checks) expect(c.label).toMatch(/on \d{1,2} \w{3} \d{4}$/);
    h.world.listingVisible = false;
    expect((await page()).homes).toEqual([]);
    h.world.listingVisible = true;
    // [R21] The badge is never stored: it goes the moment a check runs out.
    h.clock.advance(60_000);
    expect(await page()).toMatchObject({ verified_agent: false });
    h.world.activeListings = [];
  });
  it('only active agents have a page', async () => {
    const t = await token();
    const [landlord, gone] = [await h.make.user('landlord'), await h.make.user('agent', { status: 'suspended' })];
    for (const id of [landlord, gone, newId()]) expect((await p.get(`/v1/agents/${id}`, t)).code).toBe('NOT_FOUND');
  });
});

describe('the identity port', () => {
  it('erases a person', async () => {
    const x = await p.person('agent', { email: 'gone@example.com' });
    await p.checked(x.id, 'identity', { providerRef: 'ref-to-forget' });
    await h.ctx.db.tx((tx) => h.ctx.ports.identity.anonymise(x.id, tx));
    expect(await h.ctx.ports.identity.findByPhone(x.phone)).toBeNull();
    expect(await h.ctx.ports.identity.getUser(x.id)).toMatchObject({ firstName: 'Deleted', status: 'deleted' });
    expect(await h.ctx.ports.identity.contactChannels(x.id)).toEqual({ email: null, pushTokens: [] });
    expect(await h.ctx.ports.sessions.verify(x.token)).toBeNull();
    h.clock.advance(60_000);
    expect((await p.signIn(x.phone)).body.status).toBe('needs_profile'); // the number is free again
  });
  it('reveals and masks a number', async () => {
    const x = await p.person();
    expect(await h.ctx.ports.identity.revealPhone(x.id, 'sms')).toBe(x.phone);
    expect(await h.ctx.ports.identity.maskedPhone(x.id)).not.toContain(x.phone.slice(4, 11));
  });
});

describe('contracts', () => {
  const agent = () => token('agent');
  const area = async () => ({ area_ids: await areaIds(1) });
  const hours = { gap_minutes: 30, hours: [{ weekday: 1, opens: '09:00', closes: '17:00' }] };
  const get = (url: string, role: 'renter' | 'agent' | 'landlord', wrong?: 'renter' | 'agent' | 'landlord') => contractTests(h, `GET ${url}`, {
    method: 'GET', happy: async () => ({ url, status: 200, token: await token(role) }), ...(wrong ? { wrongRole: async () => ({ url, token: await token(wrong) }) } : {}),
  });
  get('/v1/me', 'renter');
  get('/v1/me/devices', 'renter');
  get('/v1/me/renter-preferences', 'renter', 'agent');
  get('/v1/me/agent-profile', 'agent', 'landlord');
  get('/v1/me/inspection-hours', 'landlord', 'renter');
  contractTests(h, 'GET /v1/agents/{id}', {
    method: 'GET', happy: async () => ({ url: `/v1/agents/${await h.make.user('agent')}`, status: 200, token: await token() }),
    outsider: async () => ({ url: `/v1/agents/${newId()}`, token: await token(), code: 'NOT_FOUND' }), invalid: async () => ({ url: '/v1/agents/x', token: await token() }),
  });
  contractTests(h, 'PATCH /v1/me', { method: 'PATCH', happy: async () => ({ url: '/v1/me', body: { first_name: 'Ngozi' }, status: 200, token: await token() }), invalid: async () => ({ url: '/v1/me', body: { phone: newPhone() }, token: await token() }) });
  contractTests(h, 'PUT /v1/me/renter-preferences', {
    method: 'PUT', happy: async () => ({ url: '/v1/me/renter-preferences', body: await area(), status: 200, token: await token() }),
    wrongRole: async () => ({ url: '/v1/me/renter-preferences', body: await area(), token: await agent() }), invalid: async () => ({ url: '/v1/me/renter-preferences', body: {}, token: await token() }),
  });
  contractTests(h, 'PATCH /v1/me/agent-profile', {
    method: 'PATCH', happy: async () => ({ url: '/v1/me/agent-profile', body: { show_agency: false }, status: 200, token: await agent() }),
    wrongRole: async () => ({ url: '/v1/me/agent-profile', body: {}, token: await token() }), invalid: async () => ({ url: '/v1/me/agent-profile', body: { years_letting: -1 }, token: await agent() }),
  });
  contractTests(h, 'PUT /v1/me/areas', {
    method: 'PUT', happy: async () => ({ url: '/v1/me/areas', body: await area(), status: 200, token: await agent() }),
    wrongRole: async () => ({ url: '/v1/me/areas', body: await area(), token: await token('landlord') }), invalid: async () => ({ url: '/v1/me/areas', body: { area_ids: [] }, token: await agent() }),
  });
  contractTests(h, 'PUT /v1/me/inspection-hours', {
    method: 'PUT', happy: async () => ({ url: '/v1/me/inspection-hours', body: hours, status: 200, token: await agent() }),
    wrongRole: async () => ({ url: '/v1/me/inspection-hours', body: hours, token: await token() }), invalid: async () => ({ url: '/v1/me/inspection-hours', body: { ...hours, gap_minutes: -1 }, token: await agent() }),
  });
  contractTests(h, 'DELETE /v1/me/devices/{id}', {
    method: 'DELETE',
    happy: async () => { const x = await p.person(); return { url: `/v1/me/devices/${(await p.get('/v1/me/devices', x.token)).body.data[0].id}`, status: 204, token: x.token }; },
    outsider: async () => { const x = await p.person(); return { url: `/v1/me/devices/${(await p.get('/v1/me/devices', x.token)).body.data[0].id}`, token: await token(), code: 'NOT_FOUND' }; },
  });
  contractTests(h, 'POST /v1/me/devices', {
    method: 'POST', idempotent: { otherBody: { id: newId(), platform: 'web', push_token: null } }, happy: async () => ({ url: '/v1/me/devices', body: { id: newId(), platform: 'ios', push_token: newId() }, status: 200, token: await token() }),
    invalid: async () => ({ url: '/v1/me/devices', body: { id: newId(), platform: 'windows', push_token: null }, token: await token() }),
  });
  contractTests(h, 'POST /v1/me/roles', {
    method: 'POST', idempotent: { otherBody: { role: 'agent' } }, happy: async () => ({ url: '/v1/me/roles', body: { role: 'landlord' }, status: 200, token: await token() }),
    invalid: async () => ({ url: '/v1/me/roles', body: { role: 'admin' }, token: await token() }),
  });
  contractTests(h, 'POST /v1/me/terms-acceptance', {
    method: 'POST', idempotent: { otherBody: { terms_version: 'x', privacy_version: 'x' } }, happy: async () => ({ url: '/v1/me/terms-acceptance', body: { terms_version: '2026-01', privacy_version: '2026-01' }, status: 200, token: await token() }),
    invalid: async () => ({ url: '/v1/me/terms-acceptance', body: {}, token: await token() }),
  });
  contractTests(h, 'POST /v1/me/agent-profile/photo-url', {
    method: 'POST', idempotent: { otherBody: { content_type: 'image/png', size: 9 } }, happy: async () => ({ url: '/v1/me/agent-profile/photo-url', body: { content_type: 'image/png', size: 10 }, status: 201, token: await agent() }),
    wrongRole: async () => ({ url: '/v1/me/agent-profile/photo-url', body: { content_type: 'image/png', size: 10 }, token: await token() }), invalid: async () => ({ url: '/v1/me/agent-profile/photo-url', body: { content_type: 'text/html', size: 10 }, token: await agent() }),
  });
});

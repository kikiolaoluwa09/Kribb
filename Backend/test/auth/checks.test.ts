import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { StaffRole } from '../../src/contracts/index.js';
import { namesMatch } from '../../src/modules/auth/checks.js';
import { authModule } from '../../src/modules/auth/index.js';
import { createServices } from '../../src/modules/auth/services.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { incomingKey } from '../../src/platform/uploads/index.js';
import { DAYS } from '../clock.js';
import { contractTests } from '../helpers/contract.js';
import { until, useHarness } from '../helpers/harness.js';
import { people, type Person } from '../helpers/people.js';

const h = useHarness({ http: true, workers: true, modules: [authModule], realSessions: true });
const p = people(h);
const HOUR = 3_600_000;
const row = async (id: string) => (await h.ctx.db.primary.select().from(schema.verificationChecks).where(eq(schema.verificationChecks.id, id)))[0]!;
const start = async (x: Person, id_type = 'nin') => p.post('/v1/verifications/identity', { id_type }, x.token);
const begun = async (x: Person) => { const r = await start(x); const id = r.body.check.id as string; return { id, ref: (await row(id)).providerRef! }; };
const settled = (id: string, status: string) => until(async () => (await row(id)).status === status);
const badges = async (id: string) => (await p.events('user.badge_changed')).filter((e) => (e as { user_id?: string }).user_id === id).map((e) => (e as { active?: boolean }).active);
const mine = async (x: Person, kind: string) => ((await p.get('/v1/verifications', x.token)).body.data as { kind: string }[]).find((c) => c.kind === kind);
/** A signed-in member of staff. */
const staff = async (roles: StaffRole[] = ['listing_reviewer']) => {
  const id = await h.make.staff(roles);
  const sid = newId();
  await h.ctx.db.primary.insert(schema.staffSessions).values({ id: sid, staffId: id, refreshTokenHash: sid, expiresAt: new Date(h.clock.now().getTime() + 12 * HOUR), lastSeenAt: h.clock.now() });
  return { id, token: createServices(h.ctx).tokens.issue('access', { sub: id, sid, role: 'staff' }).token };
};
const licence = async (x: Person, expires = '2027-06-30', scanned = true) => {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  const up = await p.post('/v1/verifications/lasrera/document-url', { content_type: 'image/png', size: image.length }, x.token);
  h.storage.objects.set(incomingKey(up.body.media_id), { body: image, contentType: 'image/png' });
  const sent = await p.post('/v1/verifications/lasrera', { licence_number: 'LAS/2026/0042', licence_expires_on: expires, document_media_id: up.body.media_id }, x.token);
  if (sent.status !== 201) throw new Error(JSON.stringify(sent.body));
  if (scanned) await until(async () => (await row(sent.body.id)).documentKey !== null);
  return sent.body.id as string;
};
const approve = (id: string, token: string, body = {}) => p.post(`/v1/ops/verifications/${id}/approve`, body, token);
const daily = () => createServices(h.ctx).checks.expire();

describe('identity', () => {
  it('[FR-2.1][R13] a passed check stores the result, method, date, reference and expiry, and nothing else', async () => {
    const x = await p.person();
    const { id, ref } = await begun(x);
    expect((await mine(x, 'identity'))).toMatchObject({ status: 'pending', label: 'Government ID and selfie check in progress' });
    await p.webhook('/webhooks/identity', h.identity.result(ref, 'approved', 'OKAFOR Chidi Emmanuel', { method: 'passport', expiresOn: '2030-01-31' }));
    await settled(id, 'approved');
    const saved = await row(id);
    expect(saved).toMatchObject({ method: 'passport', providerRef: ref, details: {}, documentKey: null, failureReason: null, checkedAt: h.clock.now() });
    expect(saved.expiresAt!.toISOString()).toBe('2030-01-31T23:00:00.000Z'); // the end of that day in Lagos
    const all = (await p.get('/v1/verifications', x.token)).body.data as { kind: string; label: string }[];
    expect(all.map((c) => c.label).sort()).toEqual(['Government ID and selfie checked on 14 Dec 2026', 'Phone number checked on 14 Dec 2026']);
    expect((await start(x)).code).toBe('STATE_CHANGED');
    expect(await p.events('verification.updated')).toContainEqual(expect.objectContaining({ check_id: id, status: 'approved', audience: [x.id] }));
  });
  it('[FR-2.1] each failure has its reason, and the person can try again', async () => {
    const x = await p.person();
    for (const reason of ['blurry_photo', 'selfie_mismatch'] as const) {
      const { id, ref } = await begun(x);
      await p.webhook('/webhooks/identity', h.identity.result(ref, 'failed', null, { reason }));
      await settled(id, 'failed');
      expect((await row(id)).failureReason).toBe(reason);
    }
    for (const name of ['Someone Else', 'Chidi Bello', null]) {
      const { id, ref } = await begun(x);
      await p.webhook('/webhooks/identity', h.identity.result(ref, 'approved', name));
      await settled(id, 'failed');
      expect((await row(id)).failureReason).toBe('name_mismatch');
    }
    expect((await start(x)).body.error).toMatchObject({ code: 'RATE_LIMITED', details: { retry_after: 24 * 3600 } });
  });
  it('[FR-2.1] if the provider is down the check waits as pending, and the app is told when to go on', async () => {
    const x = await p.person();
    h.identity.down = true;
    const r = await start(x);
    expect([r.status, r.body.provider_session_token, r.body.check.status]).toEqual([201, null, 'pending']);
    h.identity.down = false;
    await until(async () => (await p.events('verification.ready_to_start')).some((e) => (e as { check_id?: string }).check_id === r.body.check.id), 15_000);
    const again = await start(x, 'passport');
    expect(again.body).toMatchObject({ check: { id: r.body.check.id, method: 'passport' }, provider_session_token: expect.any(String) });
  });
  it('a newer attempt replaces the one before, whose late result is ignored', async () => {
    const x = await p.person();
    const [a, b] = [await begun(x), await begun(x)];
    expect(await row(a.id)).toMatchObject({ status: 'failed', failureReason: 'replaced' });
    await p.webhook('/webhooks/identity', h.identity.result(b.ref, 'approved', 'Chidi Okafor'));
    await settled(b.id, 'approved');
    await p.webhook('/webhooks/identity', h.identity.result(a.ref, 'failed', null, { reason: 'blurry_photo' }));
    await new Promise((r) => setTimeout(r, 200));
    expect([(await row(a.id)).failureReason, (await row(b.id)).status]).toEqual(['replaced', 'approved']);
  });
  it('compares names whatever their order, case and accents', () => {
    expect(namesMatch('Chidi', 'Okafor', 'OKAFOR, CHIDI EMMANUEL')).toBe(true);
    expect(namesMatch('Zoë', 'Adé-Bello', 'ade bello zoe')).toBe(true);
    for (const legal of ['Chidi Bello', 'Chid Okafor', '']) expect(namesMatch('Chidi', 'Okafor', legal), legal).toBe(false);
  });
});

describe('webhooks', () => {
  it('a repeated or early callback changes nothing twice', async () => {
    const x = await p.person();
    const { id, ref } = await begun(x);
    const callback = h.identity.result(ref, 'approved', 'Chidi Okafor');
    const answers = await Promise.all([1, 2, 3].map(() => p.webhook('/webhooks/identity', callback)));
    expect(answers.map((a) => a.statusCode)).toEqual([200, 200, 200]);
    await settled(id, 'approved');
    await new Promise((r) => setTimeout(r, 200));
    expect((await p.events('verification.updated')).filter((e) => (e as { check_id?: string; status?: string }).check_id === id && (e as { status?: string }).status === 'approved')).toHaveLength(1);
    expect((await p.webhook('/webhooks/identity', h.identity.result('someone-elses-ref', 'approved', 'X'))).statusCode).toBe(200);
  });
  it('[R20] a bad signature or an old timestamp is refused, and nothing in it is believed or kept', async () => {
    const x = await p.person();
    const { id, ref } = await begun(x);
    const good = h.identity.result(ref, 'approved', 'Chidi Okafor');
    const tampered = { ...good, raw: Buffer.from(good.raw.toString().replace(ref, `${ref}x`)) };
    h.clock.advance(HOUR);
    const [bad, stale, unsigned] = [await p.webhook('/webhooks/identity', tampered), await p.webhook('/webhooks/identity', good), await p.webhook('/webhooks/sms', { raw: Buffer.from('{}'), headers: new Headers() })];
    expect([bad.statusCode, stale.statusCode, unsigned.statusCode]).toEqual([401, 401, 401]);
    expect((await row(id)).status).toBe('pending');
  });
  it('[R20] no stored webhook, check, event, audit row or answer holds an ID number, birth date, photo or full phone number', async () => {
    const x = await p.person('agent');
    const { id, ref } = await begun(x);
    await p.webhook('/webhooks/identity', h.identity.result(ref, 'approved', 'Chidi Okafor'));
    await settled(id, 'approved');
    const tables = ['money.partner_events', 'core.verification_checks', 'ops.domain_events', 'ops.audit_log', 'ops.idempotency_keys', 'money.rejected_webhooks'];
    const found: string[] = [];
    for (const name of tables) {
      const [schemaName, table] = name.split('.');
      const { rows } = await h.ctx.db.primary.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = ${schemaName} AND table_name = ${table}`);
      if (rows[0]!.n === 1) found.push(JSON.stringify((await h.ctx.db.primary.execute(sql.raw(`SELECT t::text FROM ${name} t`))).rows));
    }
    expect(found.length).toBeGreaterThanOrEqual(5);
    const answers = JSON.stringify([(await p.get('/v1/verifications', x.token)).body, (await p.get('/v1/me', x.token)).body, (await p.get(`/v1/agents/${x.id}`, x.token)).body]);
    for (const text of [...found, answers]) for (const secret of ['12345678901', 'A01234567', '1990-04-03', 'aGVsbG8=', x.phone.slice(4), x.phone]) expect(text).not.toContain(secret);
    expect(found[0]).toContain(ref);
  });
});

describe('LASRERA', () => {
  it('[FR-2.2][R21] a reviewer approves it, and with identity in date the agent gets the badge', async () => {
    const x = await p.person('agent');
    await p.checked(x.id, 'identity');
    const id = await licence(x);
    const r = await staff();
    const item = ((await p.get('/v1/ops/verifications?kind=lasrera&limit=50', r.token)).body.data as { id: string }[]).find((c) => c.id === id);
    expect(item).toMatchObject({ subject_name: 'Chidi Okafor', licence_number: 'LAS/2026/0042', licence_expires_on: '2027-06-30', document_ready: true });
    expect((await p.get(`/v1/ops/verifications/${id}`, r.token)).body.document_url).toContain('ttl=300');
    expect((await approve(id, r.token)).body).toMatchObject({ id, status: 'approved' });
    expect(await row(id)).toMatchObject({ reviewedBy: r.id, checkedAt: h.clock.now(), method: 'staff_review' });
    expect((await row(id)).expiresAt!.toISOString()).toBe('2027-06-30T23:00:00.000Z');
    expect(await badges(x.id)).toEqual([true]);
    expect(await h.ctx.ports.verification.isVerifiedAgent(x.id, h.clock.now())).toBe(true);
    expect((await approve(id, r.token)).code).toBe('STATE_CHANGED');
    const log = JSON.stringify((await h.ctx.db.primary.execute(sql`SELECT * FROM ops.audit_log`)).rows);
    for (const action of ['viewed:verification.review', 'verification.approved']) expect(log).toContain(action);
  });
  it('[FR-2.2] a rejection says why, and approval needs the scanned document and a date that has not passed', async () => {
    const x = await p.person('agent');
    const r = await staff();
    const first = await licence(x);
    expect((await approve(first, r.token, { expires_on: '2020-01-01' })).code).toBe('VALIDATION_FAILED');
    expect((await p.post(`/v1/ops/verifications/${first}/reject`, { reason: 'licence_not_found' }, r.token)).body.status).toBe('failed');
    expect((await mine(x, 'lasrera'))).toMatchObject({ status: 'failed', reason: 'licence_not_found' });
    const unscanned = await p.checked(x.id, 'lasrera', { status: 'pending', checkedAt: null, details: { licence_expires_on: '2027-01-01' } });
    expect((await approve(unscanned, r.token)).body.error.details).toEqual({ fields: { document: 'not_scanned_yet' } });
    expect((await p.post('/v1/verifications/lasrera', { licence_number: 'LAS/1', licence_expires_on: '2020-01-01', document_media_id: newId() }, x.token)).code).toBe('VALIDATION_FAILED');
    expect(await badges(x.id)).toEqual([]);
  });
  it('a file that fails its scan fails the check', async () => {
    const x = await p.person('agent');
    const up = await p.post('/v1/verifications/lasrera/document-url', { content_type: 'image/png', size: 5 }, x.token);
    h.storage.objects.set(incomingKey(up.body.media_id), { body: Buffer.from('hello'), contentType: 'image/png' });
    const sent = await p.post('/v1/verifications/lasrera', { licence_number: 'LAS/9', licence_expires_on: '2027-01-01', document_media_id: up.body.media_id }, x.token);
    await settled(sent.body.id, 'failed');
    expect((await row(sent.body.id)).failureReason).toBe('document_unreadable');
  });
  it('[E8][FR-2.3][R21] warns 30 days ahead, then expires the check and drops the badge, once', async () => {
    const x = await p.person('agent');
    const r = await staff();
    await p.checked(x.id, 'identity');
    const id = await licence(x, '2027-01-20');
    await approve(id, r.token);
    const warnings = async () => (await p.events('verification.expiring')).filter((e) => (e as { check_id?: string }).check_id === id);
    await daily();
    expect(await warnings()).toHaveLength(0);
    h.clock.advance(8 * DAYS);
    await daily();
    await daily();
    expect(await warnings()).toEqual([expect.objectContaining({ expires_on: '2027-01-20', audience: [x.id] })]);
    h.clock.advance(30 * DAYS);
    // Already gone, before any job runs.
    expect(await h.ctx.ports.verification.isVerifiedAgent(x.id, h.clock.now())).toBe(false);
    await daily();
    await daily();
    expect((await row(id)).status).toBe('expired');
    expect(await badges(x.id)).toEqual([true, false]);
    expect((await h.ctx.ports.verification.listChecks({ type: 'user', id: x.id })).find((c) => c.kind === 'lasrera')?.status).toBe('expired');
  });
  it('[E8] renewing early keeps the badge without a gap, and stops the warning', async () => {
    const x = await p.person('agent');
    const r = await staff();
    await p.checked(x.id, 'identity');
    const soon = new Date(h.clock.now().getTime() + 10 * DAYS);
    await p.checked(x.id, 'lasrera', { expiresAt: soon });
    await approve(await licence(x, '2028-06-30'), r.token);
    await daily();
    expect((await p.events('verification.expiring')).some((e) => (e as { audience: string[] | null }).audience?.includes(x.id))).toBe(false);
    h.clock.advance(11 * DAYS);
    await daily();
    expect(await badges(x.id)).toEqual([]);
    expect(await h.ctx.ports.verification.isVerifiedAgent(x.id, h.clock.now())).toBe(true);
  });
  it('the daily job is registered and runs from its queue', async () => {
    const x = await p.person('agent');
    const id = await p.checked(x.id, 'lasrera', { expiresAt: h.clock.now() });
    await h.ctx.queues.enqueue('scheduled', { name: 'lasrera.expiry', data: {} });
    await settled(id, 'expired');
  });
});

describe('documents from other modules', () => {
  it('[FR-2.4] 02 submits a listing document, a reviewer decides it, and 02 can ask', async () => {
    const listing = { type: 'listing' as const, id: newId() };
    const submit = () => h.ctx.db.tx((tx) => h.ctx.ports.verification.submitDocument({ subject: listing, kind: 'ownership', documentKey: 'listing_document/x.pdf' }, tx));
    const [first, id] = [await submit(), await submit()];
    expect((await row(first)).failureReason).toBe('replaced');
    const r = await staff();
    expect((await approve(id, r.token)).body).toMatchObject({ subject_type: 'listing', subject_name: null });
    expect(await h.ctx.ports.verification.isApproved(listing, 'ownership', h.clock.now())).toBe(true);
    expect(await h.ctx.ports.verification.isApproved(listing, 'utility_bill', h.clock.now())).toBe(false);
  });
  it('a reviewer can’t decide an identity or phone check', async () => {
    const x = await p.person();
    const r = await staff();
    const { id } = await begun(x);
    expect((await approve(id, r.token)).code).toBe('NOT_FOUND');
    expect((await p.get(`/v1/ops/verifications/${id}`, r.token)).code).toBe('NOT_FOUND');
  });
  it('pages through the queue, oldest first', async () => {
    const r = await staff();
    for (let i = 0; i < 3; i++) { h.clock.advance(1000); await h.ctx.db.tx((tx) => h.ctx.ports.verification.submitDocument({ subject: { type: 'listing', id: newId() }, kind: 'utility_bill', documentKey: 'k' }, tx)); }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: { id: string }[]; next_cursor: string | null } = (await p.get(`/v1/ops/verifications?kind=utility_bill&limit=2${cursor ? `&cursor=${cursor}` : ''}`, r.token)).body;
      seen.push(...page.data.map((c) => c.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });
});

describe('contracts', () => {
  const token = async (role: 'renter' | 'agent' = 'renter') => (await p.person(role)).token;
  const pending = () => h.ctx.db.tx((tx) => h.ctx.ports.verification.submitDocument({ subject: { type: 'listing', id: newId() }, kind: 'ownership', documentKey: 'k' }, tx));
  contractTests(h, 'GET /v1/verifications', { method: 'GET', happy: async () => ({ url: '/v1/verifications', status: 200, token: await token() }), wrongRole: async () => ({ url: '/v1/verifications', token: (await staff()).token }) });
  contractTests(h, 'POST /v1/verifications/identity', {
    method: 'POST', idempotent: { otherBody: { id_type: 'passport' } }, happy: async () => ({ url: '/v1/verifications/identity', body: { id_type: 'nin' }, status: 201, token: await token() }),
    wrongRole: async () => ({ url: '/v1/verifications/identity', body: { id_type: 'nin' }, token: (await staff()).token }), invalid: async () => ({ url: '/v1/verifications/identity', body: { id_type: 'nin', nin: '12345678901' }, token: await token() }),
  });
  contractTests(h, 'POST /v1/verifications/lasrera/document-url', {
    method: 'POST', idempotent: { otherBody: { content_type: 'image/png', size: 9 } }, happy: async () => ({ url: '/v1/verifications/lasrera/document-url', body: { content_type: 'application/pdf', size: 9 }, status: 201, token: await token('agent') }),
    wrongRole: async () => ({ url: '/v1/verifications/lasrera/document-url', body: { content_type: 'application/pdf', size: 9 }, token: await token() }),
    invalid: async () => ({ url: '/v1/verifications/lasrera/document-url', body: { content_type: 'text/html', size: 9 }, token: await token('agent') }),
  });
  const send = (document_media_id: string) => ({ licence_number: 'LAS/7', licence_expires_on: '2029-01-01', document_media_id });
  const uploaded = async (t: string) => (await p.post('/v1/verifications/lasrera/document-url', { content_type: 'image/png', size: 9 }, t)).body.media_id as string;
  contractTests(h, 'POST /v1/verifications/lasrera', {
    method: 'POST', idempotent: { otherBody: send(newId()) }, happy: async () => { const t = await token('agent'); return { url: '/v1/verifications/lasrera', body: send(await uploaded(t)), status: 201, token: t }; },
    wrongRole: async () => ({ url: '/v1/verifications/lasrera', body: send(newId()), token: await token() }), invalid: async () => ({ url: '/v1/verifications/lasrera', body: {}, token: await token('agent') }),
    outsider: async () => ({ url: '/v1/verifications/lasrera', body: send(await uploaded(await token('agent'))), token: await token('agent'), code: 'NOT_FOUND' }),
  });
  contractTests(h, 'GET /v1/ops/verifications', {
    method: 'GET', happy: async () => ({ url: '/v1/ops/verifications', status: 200, token: (await staff()).token }), wrongRole: async () => ({ url: '/v1/ops/verifications', token: (await staff(['admin', 'support'])).token }),
    invalid: async () => ({ url: '/v1/ops/verifications?kind=identity', token: (await staff()).token }),
  });
  contractTests(h, 'GET /v1/ops/verifications/{id}', {
    method: 'GET', happy: async () => ({ url: `/v1/ops/verifications/${await pending()}`, status: 200, token: (await staff()).token }), wrongRole: async () => ({ url: `/v1/ops/verifications/${await pending()}`, token: await token('agent') }),
    invalid: async () => ({ url: '/v1/ops/verifications/x', token: (await staff()).token }), outsider: async () => ({ url: `/v1/ops/verifications/${newId()}`, token: (await staff()).token, code: 'NOT_FOUND' }),
  });
  for (const [verb, body, otherBody, bad] of [['approve', {}, { expires_on: '2031-01-01' }, { expires_on: 'soon' }], ['reject', { reason: 'not_accepted' }, { reason: 'wrong_document' }, { reason: 'because' }]] as const) {
    const url = async () => `/v1/ops/verifications/${await pending()}/${verb}`;
    contractTests(h, `POST /v1/ops/verifications/{id}/${verb}`, {
      method: 'POST', idempotent: { otherBody }, happy: async () => ({ url: await url(), body, status: 200, token: (await staff()).token }), wrongRole: async () => ({ url: await url(), body, token: (await staff(['case_lead', 'finance_ops'])).token }),
      invalid: async () => ({ url: await url(), body: bad, token: (await staff()).token }), outsider: async () => ({ url: `/v1/ops/verifications/${newId()}/${verb}`, body, token: (await staff()).token, code: 'NOT_FOUND' }),
    });
  }
});

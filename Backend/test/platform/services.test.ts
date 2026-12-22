import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { FakeStorage } from '../../src/platform/storage/fake.js';
import { assertReadyForProduction } from '../../src/context.js';
import type { Actor } from '../../src/contracts/index.js';
import { BOOTSTRAP, DEMO, seedDemo } from '../../src/platform/db/seed.js';
import { q, schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { kobo } from '../../src/platform/money/index.js';
import { incomingKey } from '../../src/platform/uploads/index.js';
import { createOpenPolicies } from '../../src/open-policies/index.js';
import { HOURS } from '../clock.js';
import { WORKED_DEAL } from '../fixtures/worked-deal.js';
import { useHarness } from '../helpers/harness.js';

const h = useHarness({ bindWorld: false });
const setConfig = async (key: string, value: unknown, effectiveFrom: Date, approvedBy: string | null = BOOTSTRAP) => {
  await h.ctx.db.primary.insert(schema.configValues).values({ key, value: sql`${JSON.stringify(value)}::jsonb`, effectiveFrom, setBy: BOOTSTRAP, approvedBy });
  await h.ctx.config.refresh();
};

describe('config', () => {
  it('[R6][R7] fees are config with an effective date, so a commission cap needs no code (G-33)', async () => {
    const at = h.clock.now();
    const get = (key: 'fees.agent_commission_bps' | 'fees.agent_commission_payer' | 'fees.commission_cap_bps' | 'fees.renter_service_fee_bps' | 'fees.landlord_agent_deal_bps' | 'fees.direct_bps', when = at) => h.ctx.config.getConfig(key, when);
    expect([await get('fees.agent_commission_bps'), await get('fees.agent_commission_payer'), await get('fees.commission_cap_bps')]).toEqual([1000, 'renter', null]);
    expect([await get('fees.renter_service_fee_bps'), await get('fees.landlord_agent_deal_bps'), await get('fees.direct_bps')]).toEqual([200, 150, { free: 400, plus: 300, pro: 200 }]);
    const law = new Date(at.getTime() + 100 * HOURS);
    await setConfig('fees.commission_cap_bps', 500, law);
    expect([await get('fees.commission_cap_bps'), await get('fees.commission_cap_bps', law)]).toEqual([null, 500]);
  });
  it('uses the latest approved value in force at the time asked about', async () => {
    const now = h.clock.now();
    await setConfig('deal.pay_by_hours', 48, new Date(now.getTime() + HOURS));
    await setConfig('deal.pay_by_hours', 99, new Date(now.getTime() + 2 * HOURS), null); // not approved
    const at = (ms: number) => h.ctx.config.getConfig('deal.pay_by_hours', new Date(now.getTime() + ms));
    expect([await at(0), await at(HOURS), await at(3 * HOURS)]).toEqual([36, 48, 48]);
    await expect(h.ctx.config.getConfig('deal.pay_by_hours', new Date(0))).rejects.toThrow('no approved value');
  });
  it('refuses a value of the wrong shape and keeps the last good set', async () => {
    await expect(setConfig('vat.rate_bps', 7.5, h.clock.now())).rejects.toThrow('vat.rate_bps');
    expect(h.ctx.config.peek('vat.rate_bps', h.clock.now())).toBe(750);
    await h.ctx.db.primary.delete(schema.configValues).where(sql`key = 'vat.rate_bps' AND effective_from = ${h.clock.now()}`);
  });
});

describe('[E23] effective deadlines', () => {
  it('reads system windows from the database', async () => {
    const at = new Date(h.clock.now().getTime() + HOURS);
    expect(await h.ctx.windows.effectiveDeadline(at)).toEqual(at);
    const id = newId();
    await h.ctx.db.primary.insert(schema.systemWindows).values({ id, status: 'maintenance', startsAt: new Date(at.getTime() - HOURS), endedAt: new Date(at.getTime() + HOURS), reason: 'test' });
    expect((await h.ctx.windows.effectiveDeadline(at)).getTime() - at.getTime()).toBe(2 * HOURS);
    expect(await h.ctx.windows.current()).toMatchObject({ status: 'maintenance' });
    await h.ctx.db.primary.delete(schema.systemWindows).where(eq(schema.systemWindows.id, id));
    expect(await h.ctx.windows.current()).toEqual({ status: 'ok', until: null });
  });
});

describe('idempotency', () => {
  const request = (key = newId(), body: unknown = { a: 1, b: [2] }) => ({ key, actorId: DEMO.chidi, route: 'POST /x', body });
  for (const mode of ['run', 'runWithProvider'] as const) {
    it(`${mode}: truly parallel requests do the work once and get the same answer`, async () => {
      let ran = 0;
      const work = async () => { ran++; await new Promise((r) => setTimeout(r, 150)); return { status: 201, body: { n: ran } }; };
      const key = newId();
      const results = await Promise.all(Array.from({ length: 6 }, () => h.ctx.idempotency[mode](request(key), work)));
      expect(ran).toBe(1);
      expect(results.map((r) => r.body)).toEqual(Array(6).fill({ n: 1 }));
      expect(results.filter((r) => r.replayed)).toHaveLength(5);
    });
    it(`${mode}: [ERR IDEMPOTENCY_CONFLICT] a different body or route is refused; key order doesn’t matter`, async () => {
      const work = async () => ({ status: 200, body: null });
      const key = newId();
      await h.ctx.idempotency[mode](request(key), work);
      expect((await h.ctx.idempotency[mode](request(key, { b: [2], a: 1 }), work)).replayed).toBe(true);
      await expect(h.ctx.idempotency[mode](request(key, { a: 2 }), work)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      await expect(h.ctx.idempotency[mode]({ ...request(key), route: 'POST /y' }, work)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    });
    it(`${mode}: failed work can be retried with the same key`, async () => {
      const key = newId();
      await expect(h.ctx.idempotency[mode](request(key), async () => { throw new Error('boom'); })).rejects.toThrow('boom');
      expect(await h.ctx.idempotency[mode](request(key), async () => ({ status: 200, body: 'ok' }))).toMatchObject({ replayed: false, body: 'ok' });
    });
  }
  it('run: the work rolls back with the key', async () => {
    const id = newId();
    await expect(h.ctx.idempotency.run(request(), async (tx) => {
      await q(tx).insert(schema.areas).values({ id, name: 'x', lga: 'y' });
      throw new Error('boom');
    })).rejects.toThrow();
    expect(await h.ctx.db.primary.select().from(schema.areas).where(eq(schema.areas.id, id))).toEqual([]);
  });
  it('runWithProvider: takes over from a process that died, after a minute', async () => {
    const r = request();
    const { sha256 } = await import('../../src/platform/crypto/index.js');
    await h.ctx.db.primary.insert(schema.idempotencyKeys).values({ key: r.key, actorId: r.actorId, route: r.route, bodyHash: sha256('{"a":1,"b":[2]}'), createdAt: new Date(h.clock.now().getTime() - 61_000) });
    expect(await h.ctx.idempotency.runWithProvider(r, async () => ({ status: 200, body: 'recovered' }))).toMatchObject({ body: 'recovered' });
  });
  it('forgets keys after 24 hours', async () => {
    const r = request();
    const work = async () => ({ status: 200, body: h.clock.now().toISOString() });
    const first = await h.ctx.idempotency.run(r, work);
    h.clock.advance(25 * HOURS);
    expect((await h.ctx.idempotency.run(r, work)).body).not.toBe(first.body);
    h.clock.advance(25 * HOURS);
    expect(await h.ctx.idempotency.purge()).toBeGreaterThan(0);
    h.clock.set('2026-12-14T09:00:00Z');
  });
});

describe('uploads', () => {
  const storage = () => h.storage;
  const jpeg = () => sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } }).withExif({ IFD0: { Copyright: 'SECRET-OWNER' }, IFD3: { GPSLatitude: '6/1 26/1 0/1' } }).jpeg().toBuffer();
  const start = async (body: Buffer, content_type = 'image/jpeg') => {
    const owner = await h.make.user('landlord');
    const { media_id } = await h.ctx.uploads.requestUrl({ owner, purpose: 'test_photo', content_type, size: body.length });
    storage().objects.set(incomingKey(media_id), { body, contentType: content_type });
    return { owner, media_id };
  };
  const finish = async (u: { owner: string; media_id: string }) => { await h.ctx.db.tx((tx) => h.ctx.uploads.complete(u, tx)); await h.ctx.uploads.process(u.media_id); };
  const row = async (id: string) => (await h.ctx.db.primary.select().from(schema.uploads).where(eq(schema.uploads.id, id)))[0]!;

  it('validates the request against the registered purpose', async () => {
    h.ctx.uploads.registerPurpose('test_photo', { contentTypes: ['image/jpeg', 'application/pdf'], maxBytes: 1_000_000, bucket: 'private' });
    const owner = await h.make.user();
    const ask = (set: object) => h.ctx.uploads.requestUrl({ owner, purpose: 'test_photo', content_type: 'image/jpeg', size: 10, ...set });
    for (const bad of [{ purpose: 'nope' }, { content_type: 'text/html' }, { size: 1_000_001 }, { size: 0 }, { size: 1.5 }]) await expect(ask(bad)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const url = await ask({});
    expect(url).toMatchObject({ expires_at: '2026-12-14T09:15:00.000Z', upload_url: expect.stringContaining('ttl=900') });
    const again = await ask({ media_id: url.media_id });
    expect(again.media_id).toBe(url.media_id);
    expect(again.upload_url).not.toBe(url.upload_url);
    await expect(ask({ media_id: url.media_id, owner: await h.make.user() })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(() => h.ctx.uploads.registerPurpose('test_photo', { contentTypes: [], maxBytes: 1, bucket: 'private' })).toThrow('already');
    expect(() => h.ctx.uploads.registerPurpose('html', { contentTypes: ['text/html'], maxBytes: 1, bucket: 'private' })).toThrow('no file check');
  });
  it('strips EXIF and GPS, and the file is unreadable until it passes', async () => {
    const original = await jpeg();
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const u = await start(original);
    await expect(h.ctx.uploads.readUrl(u.media_id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await finish(u);
    const key = await h.ctx.uploads.readyKey(u.media_id);
    const stored = storage().objects.get(key)!.body;
    expect((await sharp(stored).metadata()).exif).toBeUndefined();
    expect(stored.includes('SECRET-OWNER')).toBe(false);
    expect(await h.ctx.uploads.readUrl(u.media_id)).toContain(key);
    expect([...storage().objects.keys()].filter((k) => k.includes(u.media_id))).toEqual([key]); // no unscanned copies left
    await h.ctx.uploads.process(u.media_id); // running again does nothing
    const events = await h.ctx.db.primary.select().from(schema.domainEvents).where(eq(schema.domainEvents.aggregateId, u.media_id));
    expect(events.map((e) => e.type)).toEqual(['upload.received', 'media.ready']);
  });
  it('rejects the wrong type, the wrong size, malware, broken images and missing files', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*')]);
    const broken = Buffer.concat([(await jpeg()).subarray(0, 60), Buffer.alloc(40)]);
    const cases: [string, Buffer, string, ((id: string) => void)?][] = [
      ['wrong_type', pdf, 'image/jpeg'], ['unsafe_file', pdf, 'application/pdf'], ['unreadable_image', broken, 'image/jpeg'],
      ['wrong_size', await jpeg(), 'image/jpeg', (id) => storage().objects.set(incomingKey(id), { body: Buffer.alloc(3), contentType: 'image/jpeg' })],
      ['missing', await jpeg(), 'image/jpeg', (id) => storage().objects.delete(incomingKey(id))],
    ];
    for (const [reason, body, type, change] of cases) {
      const u = await start(body, type);
      change?.(u.media_id);
      await finish(u);
      expect(await row(u.media_id), reason).toMatchObject({ status: 'rejected', rejectReason: reason, storageKey: null });
      await expect(h.ctx.uploads.readUrl(u.media_id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });
  it('only the owner can complete an upload, and repeating it is harmless', async () => {
    const u = await start(await jpeg());
    await expect(h.ctx.db.tx(async (tx) => h.ctx.uploads.complete({ owner: await h.make.user(), media_id: u.media_id }, tx))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await finish(u);
    await h.ctx.db.tx((tx) => h.ctx.uploads.complete(u, tx));
    expect((await row(u.media_id)).status).toBe('ready');
  });
  it('is in memory here', () => expect(h.ctx.storage).toBeInstanceOf(FakeStorage));
});

describe('ports before their modules exist', () => {
  it('[R3][R4] fail safe: nothing can be released, paid or revealed', async () => {
    const { ports } = h.ctx;
    const now = h.clock.now();
    await h.ctx.db.tx(async (tx) => expect(await ports.cases.blocksRelease('d', tx)).toBe(true));
    expect(await ports.payoutAccounts.hasActive('u')).toBe(false);
    expect(await ports.inspections.hasConfirmedOnDeal('d')).toBe(false);
    expect(await ports.sessions.verify('anything')).toBeNull();
    expect(await ports.entitlements.directFeeBps('u', now)).toBe(400);
    expect(await ports.entitlements.can('u', 'leads_matching', now)).toMatchObject({ allowed: false });
    expect(await ports.sponsored.activeBoosts([], now)).toEqual(new Set());
    expect(await ports.reviews.summary('u')).toMatchObject({ count: 0 });
    for (const call of [() => ports.listings.getForDeal('l'), () => ports.terms.agreed('d'), () => ports.payments.heldForDeal('d'), () => ports.settlement.evaluateRelease('d', { kind: 'confirmation' }, null as never), () => ports.deals.lock('d', null as never)]) {
      await expect(call()).rejects.toThrow('not bound');
    }
  });
  it('[R21] identity reads the seeded people, and works out who is verified', async () => {
    await seedDemo(h.ctx);
    const { identity, verification } = h.ctx.ports; // [R21] the badge is computed from checks
    expect(await identity.findByPhone('08000000001')).toMatchObject({ id: DEMO.chidi, firstName: 'Chidi', roles: ['renter'] });
    expect(await identity.maskedPhone(DEMO.chidi)).toBe('0800 ••• 0001');
    expect(await identity.revealPhone(DEMO.chidi, 'sms')).toBe('+2348000000001');
    expect(await identity.verifiedLegalName(DEMO.tunde)).toBe('Tunde Bello');
    expect(await identity.contactChannels(DEMO.chidi)).toEqual({ email: null, pushTokens: [] });
    expect(await verification.isVerifiedAgent(DEMO.tunde, h.clock.now())).toBe(true);
    expect(await verification.isVerifiedAgent(DEMO.femi, h.clock.now())).toBe(false);
    await expect(identity.lockSignIn(DEMO.chidi, 'x')).rejects.toThrow('not bound');
  });
  it('production refuses to start while any port or adapter is a stand-in', () => {
    expect(() => assertReadyForProduction(h.ctx)).toThrow(/port settlement.*adapter payment/);
    expect(() => assertReadyForProduction({ unboundPorts: () => [], adapterRegistry: { ...h.ctx.adapterRegistry, fakes: () => [] } })).not.toThrow();
  });
  it('a port held before binding follows the real one, which binds once', async () => {
    const { reviews } = h.ctx.ports;
    const summary = async () => ({ average: 5, count: 1, breakdown: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } });
    h.ctx.bindPort('reviews', { summary });
    expect((await reviews.summary('u')).average).toBe(5);
    expect(h.ctx.unboundPorts()).not.toContain('reviews');
    expect(() => h.ctx.bindPort('reviews', { summary })).toThrow('already bound');
  });
});

describe('open questions', () => {
  it('are all unconfirmed', () => expect(h.ctx.assertLaunchGates()).toEqual(['Q1a', 'Q14', 'Q22']));
  it('Q1a: live collection is blocked until confirmed; the fake and sandbox are not', async () => {
    const live = createOpenPolicies({ config: h.ctx.config, clock: h.clock, partnerMode: 'live' });
    expect(await h.ctx.openPolicies.custody.liveCollectionAllowed()).toEqual({ allowed: true });
    expect(await live.custody.liveCollectionAllowed()).toEqual({ allowed: false, reason: 'custody_unconfirmed' });
    expect(live.custody.fundsLocationLabel({ viewer: 'renter', state: 'held' })).toMatchObject({ key: 'custody.held', text: expect.stringContaining('licensed payment partner') });
  });
  it('Q14: records what each recipient owes, and never pays the renter first', async () => {
    const plan = await h.ctx.openPolicies.postPayoutRecovery.plan({ dealId: 'd', refund: WORKED_DEAL.renterPays, paidOut: [
      { payoutId: '1', party: 'landlord', recipientId: 'l', amount: WORKED_DEAL.landlordReceives }, { payoutId: '2', party: 'agent', recipientId: 'a', amount: WORKED_DEAL.agentReceives },
      { payoutId: '3', party: 'kribb', recipientId: null, amount: WORKED_DEAL.kribbReceives }] });
    expect(plan).toMatchObject({ refundRenterNow: false, sanctionsAfterDays: 30, sanctions: ['pause_new_mandates', 'pause_new_listings'] });
    expect(plan.recoveries.map((r) => r.amount)).toEqual([WORKED_DEAL.landlordReceives, WORKED_DEAL.agentReceives, WORKED_DEAL.kribbReceives]);
    expect((await h.ctx.openPolicies.postPayoutRecovery.plan({ dealId: 'd', refund: kobo(5), paidOut: [] })).recoveries).toEqual([]);
  });
  it('Q22: VAT sits inside the fee, so the gross never changes', () => {
    const { feeVat } = h.ctx.openPolicies;
    expect(feeVat.breakdown(kobo(4_800_000), 'renter_service_fee', h.clock.now())).toEqual({ gross: 4_800_000, net: 4_465_116, vat: 334_884, vatBps: 750, treatment: 'inclusive', showOnReceipt: false });
    expect(feeVat.extraLines([], h.clock.now())).toEqual([]);
  });
});

describe('authorize', () => {
  const audited = (actorId: string) => h.ctx.db.primary.select().from(schema.auditLog).where(eq(schema.auditLog.actorId, actorId));
  const context = { accountStatus: 'active' };
  const entity = { type: 'deal', id: null };
  it('audits denied money and staff actions, even when the request fails', async () => {
    const agent: Actor = { type: 'user', id: newId(), role: 'agent', sessionId: newId() };
    await expect(h.ctx.authorize(agent, 'terms.accept', { context, entity })).rejects.toMatchObject({ code: 'ONLY_LANDLORD_ACCEPTS' });
    await expect(h.ctx.authorize(agent, 'listing.create', { context, entity })).rejects.toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
    expect((await audited(agent.id)).map((a) => a.action)).toEqual(['denied:terms.accept']); // the listing denial is routine
    const support: Actor = { type: 'staff', id: newId(), roles: ['support'], sessionId: newId() };
    await expect(h.ctx.authorize(support, 'deal.view', { context, entity, ip: '10.0.0.1' })).rejects.toThrow();
    expect(await audited(support.id)).toMatchObject([{ action: 'denied:deal.view', ip: '10.0.0.1' }]);
  });
  it('audits every staff record view, and not a party’s own', async () => {
    const admin: Actor = { type: 'staff', id: newId(), roles: ['admin'], sessionId: newId() };
    await h.ctx.authorize(admin, 'deal.view', { context, entity });
    await h.ctx.db.tx((tx) => h.ctx.authorize(admin, 'deal.search', { context, entity, tx }));
    expect((await audited(admin.id)).map((a) => a.action)).toEqual(['viewed:deal.view', 'viewed:deal.search']);
    const renter: Actor = { type: 'user', id: newId(), role: 'renter', sessionId: newId() };
    await h.ctx.authorize(renter, 'deal.view', { context, entity, resource: { participants: [{ userId: renter.id, role: 'renter', accessEndedAt: null }] } });
    expect(await audited(renter.id)).toEqual([]);
  });
});

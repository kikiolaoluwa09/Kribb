import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { authModule } from '../../src/modules/auth/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { contractTests } from '../helpers/contract.js';
import { until, useHarness } from '../helpers/harness.js';
import { newPhone, people, type Person } from '../helpers/people.js';

const h = useHarness({ http: true, workers: true, modules: [authModule], realSessions: true, env: { PUBLIC_WEB_URL: 'https://app.example.com' } });
const p = people(h);
const URL = '/v1/auth/number-change';
const MINUTE = 60_000;
const changes = (userId: string) => h.ctx.db.primary.select().from(schema.numberChanges).where(eq(schema.numberChanges.userId, userId)).orderBy(schema.numberChanges.createdAt);
const ask = async (x: Person, phone: string) => p.post(URL, { phone }, x.token, { headers: await p.stepUp(x) });
/** Up to the selfie, for someone whose identity has been checked. */
const upToSelfie = async (phone = newPhone()) => {
  const x = await p.person('landlord');
  const original = `original.${x.id}`;
  await p.checked(x.id, 'identity', { providerRef: original });
  const started = await ask(x, phone);
  const confirmed = await p.post(URL, { challenge_id: started.body.challenge_id, code: p.lastCode(phone) }, x.token);
  const ref = (await changes(x.id)).at(-1)!.providerRef!;
  return { x, phone, original, started, confirmed, ref };
};
const status = async (x: Person) => (await changes(x.id)).at(-1)!.status;

describe('changing number', () => {
  it('[E19][FR-1.6] a matched selfie moves the number, ends every session, freezes payouts for 48 hours and warns the old number', async () => {
    const s = await upToSelfie();
    expect(s.confirmed.body).toEqual({ status: 'selfie_pending', provider_session_token: `session_${s.ref}` });
    expect(h.identity.selfieMatches.at(-1)).toEqual({ ref: s.ref, originalRef: s.original });
    // Nothing has moved yet.
    expect((await h.ctx.ports.identity.findByPhone(s.phone))).toBeNull();
    const callback = h.identity.result(s.ref, 'approved', null);
    for (let i = 0; i < 2; i++) expect((await p.webhook('/webhooks/identity', callback)).statusCode).toBe(200);
    await until(async () => (await status(s.x)) === 'completed');
    expect((await h.ctx.ports.identity.findByPhone(s.phone))?.id).toBe(s.x.id);
    expect(await h.ctx.ports.identity.findByPhone(s.x.phone)).toBeNull();
    expect(await h.ctx.ports.sessions.verify(s.x.token)).toBeNull();
    expect(h.world.freezes.filter((f) => f.userId === s.x.id)).toEqual([{ userId: s.x.id, until: new Date(h.clock.now().getTime() + 48 * 60 * MINUTE) }]);
    await until(() => h.sms.sent.some((m) => m.to === s.x.phone && m.body.includes('different phone number')));
    expect(h.sms.sent.findLast((m) => m.to === s.x.phone)!.body).toContain(`/not-me/${s.started.body.challenge_id}`);
    await until(async () => (await changes(s.x.id))[0]!.oldPhoneEnc === null);
    // The old number's holder can still stop it.
    expect((await p.post('/v1/auth/not-me', { challenge_id: s.started.body.challenge_id })).status).toBe(202);
    expect((await h.ctx.ports.identity.getUser(s.x.id))?.status).toBe('locked');
  });
  it('[E19] a selfie that does not match changes nothing', async () => {
    const s = await upToSelfie();
    await p.webhook('/webhooks/identity', h.identity.result(s.ref, 'failed', null, { reason: 'selfie_mismatch' }));
    await until(async () => (await status(s.x)) === 'failed');
    expect((await h.ctx.ports.identity.findByPhone(s.x.phone))?.id).toBe(s.x.id);
    expect(await h.ctx.ports.sessions.verify(s.x.token)).not.toBeNull();
    expect(h.world.freezes.some((f) => f.userId === s.x.id)).toBe(false);
    expect(await p.events('security.number_change_failed')).toContainEqual(expect.objectContaining({ user_id: s.x.id }));
  });
  it('[R20] a number that already has an account is answered normally, then refused without saying why', async () => {
    const other = await p.person();
    h.clock.advance(MINUTE);
    const s = await upToSelfie(other.phone);
    expect([s.started.status, s.confirmed.body.status]).toEqual([200, 'selfie_pending']);
    await p.webhook('/webhooks/identity', h.identity.result(s.ref, 'approved', null));
    await until(async () => (await status(s.x)) === 'failed');
    expect((await h.ctx.ports.identity.findByPhone(other.phone))?.id).toBe(other.id);
    const told = (await p.events('security.number_change_failed')).find((e) => (e as { user_id?: string }).user_id === s.x.id)!;
    expect(Object.keys(told).sort()).toEqual(['audience', 'number_change_id', 'user_id']);
  });
  it('an account with no identity check goes to a person, and nothing changes meanwhile', async () => {
    const x = await p.person();
    const phone = newPhone();
    const started = await ask(x, phone);
    expect((await p.post(URL, { challenge_id: started.body.challenge_id, code: p.lastCode(phone) }, x.token)).body).toEqual({ status: 'manual_review' });
    expect(await status(x)).toBe('manual_review');
    expect(await p.events('security.case_needed')).toContainEqual(expect.objectContaining({ user_id: x.id, reason: 'number_change_review' }));
    expect((await h.ctx.ports.identity.findByPhone(x.phone))?.id).toBe(x.id);
  });
  it('an identity check that has expired does not count', async () => {
    const x = await p.person();
    await p.checked(x.id, 'identity', { providerRef: 'old', expiresAt: h.clock.now() });
    const phone = newPhone();
    const started = await ask(x, phone);
    expect((await p.post(URL, { challenge_id: started.body.challenge_id, code: p.lastCode(phone) }, x.token)).body.status).toBe('manual_review');
  });
  it('[ERR STEP_UP_REQUIRED] needs a fresh step-up to begin', async () => {
    const x = await p.person();
    expect((await p.post(URL, { phone: newPhone() }, x.token)).code).toBe('STEP_UP_REQUIRED');
    const old = await p.stepUp(x);
    h.clock.advance(6 * MINUTE);
    expect((await p.post(URL, { phone: newPhone() }, x.token, { headers: old })).code).toBe('STEP_UP_REQUIRED');
  });
  it('[ERR PROVIDER_ERROR] if the identity provider is down, the same code can be sent again', async () => {
    const x = await p.person();
    await p.checked(x.id, 'identity', { providerRef: 'original' });
    const phone = newPhone();
    const body = { challenge_id: (await ask(x, phone)).body.challenge_id, code: p.lastCode(phone) };
    h.identity.down = true;
    const refused = await p.post(URL, body, x.token);
    h.identity.down = false;
    expect(refused.code).toBe('PROVIDER_ERROR');
    expect((await p.post(URL, body, x.token)).body.status).toBe('selfie_pending');
    expect((await p.post(URL, body, x.token)).code).toBe('OTP_EXPIRED');
  });
  it('[ERR OTP_INVALID] a wrong code moves nothing; the current number and another person’s challenge are refused', async () => {
    const [x, y] = [await p.person(), await p.person()];
    const phone = newPhone();
    const started = await ask(x, phone);
    const code = p.lastCode(phone);
    expect((await p.post(URL, { challenge_id: started.body.challenge_id, code: p.wrong(code) }, x.token)).code).toBe('OTP_INVALID');
    expect((await p.post(URL, { challenge_id: started.body.challenge_id, code }, y.token)).code).toBe('OTP_EXPIRED');
    h.clock.advance(MINUTE);
    expect((await ask(x, x.phone)).body.error.details).toEqual({ fields: { phone: 'same_number' } });
  });
  it('a second request replaces the first', async () => {
    const x = await p.person();
    const first = await ask(x, newPhone());
    h.clock.advance(MINUTE);
    const phone = newPhone();
    await ask(x, phone);
    expect((await changes(x.id)).map((c) => c.status).sort()).toEqual(['code_pending', 'failed']);
    expect((await p.post(URL, { challenge_id: first.body.challenge_id, code: '123456' }, x.token)).code).toBe('OTP_EXPIRED');
  });
  it('[FR-1.5] whoever holds a mistyped new number can’t lock the account with the code', async () => {
    const x = await p.person();
    const phone = newPhone();
    const { body } = await ask(x, phone);
    await p.post('/v1/auth/not-me', { challenge_id: body.challenge_id, code: p.lastCode(phone) });
    expect((await h.ctx.ports.identity.getUser(x.id))?.status).toBe('active');
  });
  it('a locked account can’t finish a change', async () => {
    const s = await upToSelfie();
    await h.ctx.ports.identity.lockSignIn(s.x.id, 'test');
    await p.webhook('/webhooks/identity', h.identity.result(s.ref, 'approved', null));
    await new Promise((r) => setTimeout(r, 300));
    expect(await status(s.x)).toBe('failed');
    expect((await h.ctx.ports.identity.findByPhone(s.x.phone))?.id).toBe(s.x.id);
  });
  contractTests(h, `POST ${URL} (ask)`, {
    method: 'POST', idempotent: { otherBody: { phone: '+2348000000001' } },
    happy: async () => { const x = await p.person(); return { url: URL, body: { phone: newPhone() }, headers: await p.stepUp(x), status: 200, token: x.token }; },
    invalid: async () => ({ url: URL, body: { phone: '0800' }, token: (await p.person()).token }),
  });
  contractTests(h, `POST ${URL} (confirm)`, {
    method: 'POST', idempotent: { otherBody: { challenge_id: newId(), code: '000000' } },
    happy: async () => { const x = await p.person(); const phone = newPhone(); const { body } = await ask(x, phone); return { url: URL, body: { challenge_id: body.challenge_id, code: p.lastCode(phone) }, status: 200, token: x.token }; },
  });
});

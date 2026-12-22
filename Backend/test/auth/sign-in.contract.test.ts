import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { authModule } from '../../src/modules/auth/index.js';
import { newId } from '../../src/platform/ids.js';
import { contractTests } from '../helpers/contract.js';
import { useHarness } from '../helpers/harness.js';
import { newPhone, people } from '../helpers/people.js';

const h = useHarness({ http: true, modules: [authModule], realSessions: true });
const p = people(h);
const device = () => ({ id: newId(), platform: 'android' });

describe('signed-in routes', () => {
  contractTests(h, 'POST /v1/auth/switch-role', {
    method: 'POST', idempotent: { otherBody: { role: 'renter' } },
    happy: async () => ({ url: '/v1/auth/switch-role', body: { role: 'landlord' }, status: 200, token: (await p.person(['landlord', 'renter'])).token }),
    wrongRole: async () => ({ url: '/v1/auth/switch-role', body: { role: 'agent' }, token: (await p.person()).token }),
    invalid: async () => ({ url: '/v1/auth/switch-role', body: { role: 'admin' }, token: (await p.person()).token }),
  });
  contractTests(h, 'POST /v1/auth/logout', {
    method: 'POST', idempotent: { otherBody: { all_devices: true } },
    happy: async () => ({ url: '/v1/auth/logout', body: {}, status: 200, token: (await p.person()).token }),
    invalid: async () => ({ url: '/v1/auth/logout', body: { everyone: true }, token: (await p.person()).token }),
  });
  contractTests(h, 'POST /v1/auth/step-up (ask)', {
    method: 'POST', idempotent: { otherBody: { channel: 'sms' } },
    happy: async () => ({ url: '/v1/auth/step-up', body: {}, status: 200, token: (await p.person()).token }),
    invalid: async () => ({ url: '/v1/auth/step-up', body: { channel: 'email' }, token: (await p.person()).token }),
  });
  contractTests(h, 'POST /v1/auth/step-up (confirm)', {
    method: 'POST', idempotent: { otherBody: { challenge_id: newId(), code: '123456' } },
    happy: async () => {
      const x = await p.person();
      const { body } = await p.post('/v1/auth/step-up', {}, x.token);
      return { url: '/v1/auth/step-up', body: { challenge_id: body.challenge_id, code: p.lastCode(x.phone) }, status: 200, token: x.token };
    },
  });
  it('[ERR OTP_EXPIRED] another person’s step-up challenge is no use, even with its code', async () => {
    const [x, y] = [await p.person(), await p.person()];
    const { body } = await p.post('/v1/auth/step-up', {}, x.token);
    expect((await p.post('/v1/auth/step-up', { challenge_id: body.challenge_id, code: p.lastCode(x.phone) }, y.token)).code).toBe('OTP_EXPIRED');
    // Nor is a sign-in code.
    h.clock.advance(60_000);
    const c = await p.askCode(y.phone);
    expect((await p.post('/v1/auth/step-up', c, y.token)).code).toBe('OTP_EXPIRED');
  });
});

describe('routes without a session', () => {
  const profile = { first_name: 'Ada', last_name: 'Nwosu', role: 'renter', terms_version: '2026-01', privacy_version: '2026-01' };
  const calls: Record<string, () => Promise<{ body: Record<string, unknown>; other: Record<string, unknown>; bad: Record<string, unknown>; token?: string }>> = {
    '/v1/auth/otp': async () => { const body = { phone: newPhone(), device_id: newId() }; return { body, other: { ...body, phone: newPhone() }, bad: { ...body, phone: '0803' } }; },
    '/v1/auth/otp/verify': async () => { const body = { ...(await p.askCode(newPhone())), device: device() }; return { body, other: { ...body, code: p.wrong(body.code) }, bad: { ...body, code: '12' } }; },
    '/v1/auth/refresh': async () => { const body = { refresh_token: (await p.person()).refresh }; return { body, other: { refresh_token: 'something-else-altogether' }, bad: {} }; },
    '/v1/auth/not-me': async () => ({ body: { challenge_id: newId() }, other: { challenge_id: newId() }, bad: { challenge_id: 'x' } }),
    '/v1/me': async () => ({ body: profile, other: { ...profile, first_name: 'Bisi' }, bad: { ...profile, role: 'admin' }, token: (await p.signIn(newPhone())).body.sign_up_token as string }),
  };
  for (const [url, prepare] of Object.entries(calls)) {
    it(`POST ${url}: the same key and body returns the first result`, async () => {
      const { body, token } = await prepare();
      const key = crypto.randomUUID();
      const [first, second] = [await p.post(url, body, token, { key }), await p.post(url, body, token, { key })];
      expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
      expect([second.status, second.body, second.headers['idempotency-replayed']]).toEqual([first.status, first.body, 'true']);
    });
    it(`[ERR IDEMPOTENCY_CONFLICT] POST ${url}: the same key with a different body is refused`, async () => {
      const { body, other, token } = await prepare();
      const key = crypto.randomUUID();
      await p.post(url, body, token, { key });
      expect(await p.post(url, other, token, { key })).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    });
    it(`[ERR VALIDATION_FAILED] POST ${url}: rejects bad input and a missing key`, async () => {
      const { bad, body, token } = await prepare();
      expect((await p.post(url, bad, token)).code).toBe('VALIDATION_FAILED');
      expect((await p.post(url, { ...body, extra: 1 }, token)).code).toBe('VALIDATION_FAILED');
      expect((await p.post(url, body, token, { headers: { 'idempotency-key': '' } })).code).toBe('VALIDATION_FAILED');
    });
  }
  it('a wrong code replays as wrong, without using up another try', async () => {
    const c = await p.askCode(newPhone());
    const body = { challenge_id: c.challenge_id, code: p.wrong(c.code), device: device() };
    const key = crypto.randomUUID();
    const answers = [await p.post('/v1/auth/otp/verify', body, undefined, { key }), await p.post('/v1/auth/otp/verify', body, undefined, { key })];
    expect(answers.map((r) => r.body.error.details as unknown)).toEqual([{ tries_left: 4 }, { tries_left: 4 }]);
  });
  it('stored answers never hold a token, a number or a code in the clear', async () => {
    const phone = newPhone();
    const c = await p.askCode(phone);
    const { body } = await p.post('/v1/auth/otp/verify', { ...c, device: device() });
    const made = await p.post('/v1/me', profile, body.sign_up_token);
    const { rows } = await h.ctx.db.primary.execute<{ response: unknown }>(sql`SELECT response FROM ops.idempotency_keys`);
    const text = JSON.stringify(rows);
    for (const secret of [body.sign_up_token, made.body.access_token, made.body.refresh_token, phone, phone.slice(4)]) expect(text).not.toContain(secret);
  });
});

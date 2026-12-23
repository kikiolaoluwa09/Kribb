import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { authModule } from '../../src/modules/auth/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { DAYS } from '../clock.js';
import { useHarness } from '../helpers/harness.js';
import { newPhone, people } from '../helpers/people.js';

const h = useHarness({ http: true, modules: [authModule], realSessions: true, env: { PUBLIC_WEB_URL: 'https://app.example.com' } });
const p = people(h);
const MINUTE = 60_000;
const device = () => ({ id: newId(), platform: 'ios' as const });
const verify = (challenge_id: string, code: string) => p.post('/v1/auth/otp/verify', { challenge_id, code, device: device() });
const challenge = async (id: string) => (await h.ctx.db.primary.select().from(schema.otpChallenges).where(eq(schema.otpChallenges.id, id)))[0]!;

describe('codes', () => {
  it('[FR-1.1] a new number gets a sign-up token, creates a profile and is signed in', async () => {
    const phone = newPhone();
    const first = await p.signIn(phone);
    expect(first.body).toMatchObject({ status: 'needs_profile', sign_up_token: expect.any(String) });
    const profile = { first_name: 'Ada', last_name: 'Nwosu', role: 'renter', terms_version: '2026-01', privacy_version: '2026-01' };
    const made = await p.post('/v1/me', profile, first.body.sign_up_token);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await h.ctx.ports.sessions.verify(made.body.access_token))?.actor).toMatchObject({ type: 'user', role: 'renter' });
    // The number is taken now, so the token can't make a second account.
    expect((await p.post('/v1/me', profile, first.body.sign_up_token)).code).toBe('STATE_CHANGED');
    expect(await p.events('security.new_device')).toHaveLength(0);
    h.clock.advance(2 * MINUTE);
    expect((await p.signIn(phone)).body.status).toBe('signed_in');
  });
  it('[ERR UNAUTHENTICATED][ERR VALIDATION_FAILED] a profile needs a live sign-up token and the current legal versions', async () => {
    const { body } = await p.signIn(newPhone());
    const profile = { first_name: 'Ada', last_name: 'Nwosu', role: 'renter', terms_version: '2026-01', privacy_version: '2026-01' };
    expect((await p.post('/v1/me', profile)).code).toBe('UNAUTHENTICATED');
    expect((await p.post('/v1/me', profile, 'x'.repeat(80))).code).toBe('UNAUTHENTICATED');
    const stale = await p.post('/v1/me', { ...profile, terms_version: '2020-01' }, body.sign_up_token);
    expect(stale.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: { terms_version: 'not_current' } } });
    expect((await p.post('/v1/me', { ...profile, first_name: '08000000001' }, body.sign_up_token)).code).toBe('VALIDATION_FAILED');
    h.clock.advance(31 * MINUTE);
    expect((await p.post('/v1/me', profile, body.sign_up_token)).code).toBe('UNAUTHENTICATED');
  });
  it('[FR-1.2] the code is six digits, kept only as a keyed hash, and lasts five minutes', async () => {
    const phone = newPhone();
    const a = await p.askCode(phone);
    expect(a.code).toMatch(/^\d{6}$/);
    const row = await challenge(a.challenge_id);
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.phoneEnc!.includes(phone.slice(4))).toBe(false);
    expect(h.sms.sent.at(-1)!.body).toContain(`https://app.example.com/not-me/${a.challenge_id}`);
    h.clock.advance(5 * MINUTE);
    expect((await verify(a.challenge_id, a.code)).code).toBe('OTP_EXPIRED');
  });
  it('[ERR OTP_EXPIRED] a code works once', async () => {
    const a = await p.askCode(newPhone());
    expect((await verify(a.challenge_id, a.code)).status).toBe(200);
    expect((await verify(a.challenge_id, a.code)).code).toBe('OTP_EXPIRED');
    expect((await verify(newId(), a.code)).code).toBe('OTP_EXPIRED');
  });
  it('[FR-1.2] a new code is allowed after 60 seconds and cancels the older one', async () => {
    const phone = newPhone();
    const a = await p.askCode(phone);
    const early = await p.post('/v1/auth/otp', { phone, device_id: newId() });
    expect(early.body.error).toMatchObject({ code: 'RATE_LIMITED', details: { retry_after: 60 } });
    h.clock.advance(MINUTE);
    const b = await p.askCode(phone);
    expect((await verify(a.challenge_id, a.code)).code).toBe('OTP_EXPIRED');
    expect((await verify(b.challenge_id, b.code)).status).toBe(200);
  });
  it('[FR-1.2] voice opens after the first resend, or once a text is reported undelivered', async () => {
    const [phone, other] = [newPhone(), newPhone()];
    const mine = newId();
    const ask = (to: string, channel: string, device_id = mine) => p.post('/v1/auth/otp', { phone: to, channel, device_id });
    expect((await ask(phone, 'voice')).body.error.details).toEqual({ fields: { channel: 'voice_not_available_yet' } });
    expect((await ask(phone, 'sms')).body.voice_available).toBe(false);
    h.clock.advance(MINUTE);
    expect((await ask(phone, 'sms')).body.voice_available).toBe(true);
    h.clock.advance(MINUTE);
    expect((await ask(phone, 'voice', newId())).code).toBe('VALIDATION_FAILED'); // another device learns nothing from this one's requests
    expect((await ask(phone, 'voice')).status).toBe(200);
    expect(h.sms.sent.at(-1)).toMatchObject({ kind: 'voice', to: phone });

    const sent = await ask(other, 'sms');
    const ref = (await challenge(sent.body.challenge_id)).providerRef!;
    const report = h.sms.report(ref, 'sms.failed');
    for (let i = 0; i < 2; i++) expect((await p.webhook('/webhooks/sms', report)).statusCode).toBe(200);
    h.clock.advance(MINUTE);
    expect((await ask(other, 'voice')).status).toBe(200);
  });
  it('[ERR PROVIDER_ERROR] a text that certainly was not sent leaves no trace; one that may have been is honoured', async () => {
    const phone = newPhone();
    h.sms.failing = 'refuse';
    expect((await p.post('/v1/auth/otp', { phone, device_id: newId() })).code).toBe('PROVIDER_ERROR');
    h.sms.failing = 'lose';
    const r = await p.post('/v1/auth/otp', { phone, device_id: newId() });
    h.sms.failing = null;
    expect(r.status).toBe(200); // no wait: the refused one didn't count
    expect((await verify(r.body.challenge_id, p.lastCode(phone))).status).toBe(200);
  });
  it('[ERR VALIDATION_FAILED] only Nigerian numbers in full are accepted', async () => {
    for (const phone of ['08000000001', '+447700900000', '+23480000000', '+2346000000001']) expect((await p.post('/v1/auth/otp', { phone, device_id: newId() })).code, phone).toBe('VALIDATION_FAILED');
  });
});

describe('limits', () => {
  it('[ERR OTP_INVALID][ERR SIGN_IN_PAUSED][FR-1.3] five wrong tries kill the code and pause the number for 30 minutes', async () => {
    const phone = newPhone();
    const a = await p.askCode(phone);
    for (let left = 4; left > 0; left--) expect((await verify(a.challenge_id, p.wrong(a.code))).body.error).toMatchObject({ code: 'OTP_INVALID', details: { tries_left: left } });
    const paused = await verify(a.challenge_id, p.wrong(a.code));
    expect([paused.status, paused.body.error.details]).toEqual([423, { retry_at: new Date(h.clock.now().getTime() + 30 * MINUTE).toISOString() }]);
    expect((await verify(a.challenge_id, a.code)).code).toBe('SIGN_IN_PAUSED');
    h.clock.advance(MINUTE);
    expect((await p.post('/v1/auth/otp', { phone, device_id: newId() })).code).toBe('SIGN_IN_PAUSED');
    h.clock.advance(29 * MINUTE);
    const b = await p.askCode(phone);
    expect((await verify(b.challenge_id, b.code)).status).toBe(200);
  });
  it('[FR-1.3] failures add up across codes, and old ones stop counting', async () => {
    const phone = newPhone();
    const a = await p.askCode(phone);
    for (let i = 0; i < 4; i++) await verify(a.challenge_id, p.wrong(a.code));
    h.clock.advance(2 * MINUTE);
    const b = await p.askCode(phone);
    expect((await verify(b.challenge_id, p.wrong(b.code))).code).toBe('SIGN_IN_PAUSED');
    const other = newPhone();
    const c = await p.askCode(other);
    for (let i = 0; i < 4; i++) await verify(c.challenge_id, p.wrong(c.code));
    h.clock.advance(31 * MINUTE);
    const d = await p.askCode(other);
    expect((await verify(d.challenge_id, p.wrong(d.code))).code).toBe('OTP_INVALID');
  });
  it('[FR-1.3] fifty guesses sent at once still get only five tries', async () => {
    const a = await p.askCode(newPhone());
    const guesses = Array.from({ length: 50 }, (_, i) => String((Number(a.code) + 1 + i) % 1_000_000).padStart(6, '0'));
    const codes = (await Promise.all(guesses.map((g) => verify(a.challenge_id, g)))).map((r) => r.code);
    expect(codes.filter((c) => c === 'OTP_INVALID')).toHaveLength(4);
    expect(codes.filter((c) => c === 'SIGN_IN_PAUSED')).toHaveLength(46);
    expect((await challenge(a.challenge_id)).attempts).toBe(5);
  });
  it('[ERR RATE_LIMITED][FR-1.3] five codes an hour for a number, whoever asks, even all at once', async () => {
    const phone = newPhone();
    const ask = () => p.post('/v1/auth/otp', { phone, device_id: newId() });
    expect((await Promise.all(Array.from({ length: 5 }, ask))).filter((r) => r.status === 200)).toHaveLength(1);
    for (let i = 0; i < 4; i++) { h.clock.advance(MINUTE); expect((await ask()).status).toBe(200); }
    h.clock.advance(MINUTE);
    expect((await ask()).body.error).toMatchObject({ code: 'RATE_LIMITED', details: { retry_after: 55 * 60 } });
    h.clock.advance(55 * MINUTE);
    expect((await ask()).status).toBe(200);
  });
  it('[ERR RATE_LIMITED][FR-1.3] ten an hour for a device and fifty for an address', async () => {
    const id = newId();
    const from = async (device_id: string, ip: string) => (await p.post('/v1/auth/otp', { phone: newPhone(), device_id }, undefined, { headers: { 'x-forwarded-for': ip } })).status;
    const one = await Promise.all(Array.from({ length: 11 }, (_, i) => from(id, `192.0.2.${i}`)));
    expect(one.filter((s) => s === 429)).toHaveLength(1);
    const many = await Promise.all(Array.from({ length: 51 }, () => from(newId(), '198.51.100.7')));
    expect(many.filter((s) => s === 429)).toHaveLength(1);
  });
});

describe('what a stranger can learn', () => {
  it('[R20] a known number and an unknown one get the same answer and the same work', async () => {
    const known = await p.person();
    h.clock.advance(MINUTE);
    const before = h.sms.sent.length;
    const [a, b] = [await p.post('/v1/auth/otp', { phone: known.phone, device_id: newId() }), await p.post('/v1/auth/otp', { phone: newPhone(), device_id: newId() })];
    const shape = (r: typeof a) => ({ status: r.status, keys: Object.keys(r.body), resend: r.body.resend_at, voice: r.body.voice_available });
    expect(shape(a)).toEqual(shape(b));
    expect(h.sms.sent.length - before).toBe(2); // both wait for a message to go out, so timing gives nothing away
    const [wrongKnown, wrongUnknown] = [await verify(a.body.challenge_id, '000000'), await verify(b.body.challenge_id, '000000')];
    const { request_id: _a, ...left } = wrongKnown.body.error;
    const { request_id: _b, ...right } = wrongUnknown.body.error;
    expect(left).toEqual(right);
  });
  it('[ERR ACCOUNT_SUSPENDED] a locked account looks normal until the code is entered', async () => {
    const x = await p.person();
    await h.ctx.ports.identity.lockSignIn(x.id, 'test');
    expect((await p.get('/v1/auth/none', x.token)).status).toBe(404);
    h.clock.advance(MINUTE);
    const r = await p.signIn(x.phone);
    expect(r.code).toBe('ACCOUNT_SUSPENDED');
  });
});

describe('sessions', () => {
  const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sub: string; sid: string; role: string; exp: number };
  it('[FR-1.4] the access token is a 15-minute EdDSA JWT with four claims', async () => {
    const x = await p.person();
    expect(JSON.parse(Buffer.from(x.token.split('.')[0]!, 'base64url').toString())).toMatchObject({ alg: 'EdDSA' });
    const claims = claimsOf(x.token);
    expect(Object.keys(claims).sort()).toEqual(['exp', 'role', 'sid', 'sub']);
    expect(claims.exp * 1000 - h.clock.now().getTime()).toBe(15 * MINUTE);
    h.clock.advance(15 * MINUTE);
    expect(await h.ctx.ports.sessions.verify(x.token)).toBeNull();
  });
  it('[R20] a changed, unsigned or wrong-kind token is refused', async () => {
    const x = await p.person(['renter', 'landlord']);
    const [head, body, signature] = x.token.split('.') as [string, string, string];
    const as = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const step = (await p.stepUp(x))['x-step-up-token']!;
    const forged = [
      `${head}.${as({ ...claimsOf(x.token), role: 'landlord' })}.${signature}`, `${as({ alg: 'none', typ: 'at+jwt' })}.${body}.`, `${as({ alg: 'HS256', typ: 'at+jwt' })}.${body}.${signature}`, `${head}.${body}`, step, 'x',
    ];
    for (const t of forged) expect(await h.ctx.ports.sessions.verify(t), t.slice(0, 40)).toBeNull();
    const actor = (await h.ctx.ports.sessions.verify(x.token))!.actor;
    expect(await h.ctx.ports.sessions.verifyStepUp(x.token, actor)).toBe(false);
    expect(await h.ctx.ports.sessions.verifyStepUp(step, actor)).toBe(true);
    expect(await h.ctx.ports.sessions.verifyStepUp(step, { ...actor, sessionId: newId() })).toBe(false);
    h.clock.advance(5 * MINUTE);
    expect(await h.ctx.ports.sessions.verifyStepUp(step, actor)).toBe(false);
  });
  it('[FR-1.4] refresh rotates every time and slides 60 days; the token is stored hashed', async () => {
    const x = await p.person();
    h.clock.advance(59 * DAYS);
    const r = await p.post('/v1/auth/refresh', { refresh_token: x.refresh });
    expect(r.status).toBe(200);
    expect(r.body.refresh_token).not.toBe(x.refresh);
    expect(new Date(r.body.refresh_expires_at).getTime() - h.clock.now().getTime()).toBe(60 * DAYS);
    const rows = JSON.stringify(await h.ctx.db.primary.select().from(schema.sessions).where(eq(schema.sessions.userId, x.id)));
    expect(rows).not.toContain(r.body.refresh_token);
    h.clock.advance(60 * DAYS);
    expect((await p.post('/v1/auth/refresh', { refresh_token: r.body.refresh_token })).code).toBe('UNAUTHENTICATED');
  });
  it('[FR-1.4] reusing an old refresh token ends the session and warns its owner', async () => {
    const x = await p.person();
    const first = await p.post('/v1/auth/refresh', { refresh_token: x.refresh });
    expect((await p.post('/v1/auth/refresh', { refresh_token: x.refresh })).code).toBe('UNAUTHENTICATED');
    expect(await h.ctx.ports.sessions.verify(first.body.access_token)).toBeNull();
    expect((await p.post('/v1/auth/refresh', { refresh_token: first.body.refresh_token })).code).toBe('UNAUTHENTICATED');
    expect(await p.events('security.session_revoked')).toContainEqual(expect.objectContaining({ user_id: x.id, reason: 'refresh_reused', audience: [x.id] }));
    expect((await p.post('/v1/auth/refresh', { refresh_token: 'never-was-a-refresh-token' })).code).toBe('UNAUTHENTICATED');
  });
  it('[FR-1.4] of two refreshes at once only one wins, and a lost answer can be fetched again', async () => {
    const x = await p.person();
    const key = crypto.randomUUID();
    const once = await p.post('/v1/auth/refresh', { refresh_token: x.refresh }, undefined, { key });
    const again = await p.post('/v1/auth/refresh', { refresh_token: x.refresh }, undefined, { key });
    expect(again.body).toEqual(once.body);
    const both = await Promise.all([1, 2].map(() => p.post('/v1/auth/refresh', { refresh_token: once.body.refresh_token })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
  });
  it('[FR-1.4] a new device is recorded and announced; the last mode used comes back', async () => {
    const x = await p.person(['renter', 'landlord']);
    await p.post('/v1/auth/switch-role', { role: 'landlord' }, x.token);
    h.clock.advance(MINUTE);
    const fresh = newId();
    const r = await p.signIn(x.phone, fresh, { 'cloudfront-viewer-country': 'NG' });
    expect(r.body.session.role).toBe('landlord');
    expect(await p.events('security.new_device')).toContainEqual({ user_id: x.id, device_id: expect.any(String), challenge_id: r.challenge_id, ip_country: 'NG', audience: [x.id] });
    const rows = await h.ctx.db.primary.select().from(schema.sessions).where(eq(schema.sessions.userId, x.id));
    expect(rows.find((s) => s.ipCountry === 'NG')).toMatchObject({ lastSeenAt: h.clock.now(), revokedAt: null });
    const count = async () => (await p.events('security.new_device')).filter((e) => (e as { user_id?: string }).user_id === x.id).length;
    const before = await count();
    h.clock.advance(MINUTE);
    await p.signIn(x.phone, fresh);
    expect(await count()).toBe(before);
    expect(await h.ctx.ports.sessions.verify(r.body.session.access_token)).toBeNull(); // replaced by the newer session on that device
  });
  it('[FR-1.7] switching mode keeps the session, and the old mode’s token stops at once', async () => {
    const x = await p.person(['renter', 'landlord']);
    const r = await p.post('/v1/auth/switch-role', { role: 'landlord' }, x.token);
    expect(claimsOf(r.body.access_token)).toMatchObject({ sid: claimsOf(x.token).sid, role: 'landlord' });
    expect(await h.ctx.ports.sessions.verify(x.token)).toBeNull();
    expect((await p.post('/v1/auth/refresh', { refresh_token: x.refresh })).body.role).toBe('landlord');
    expect((await p.post('/v1/auth/switch-role', { role: 'agent' }, r.body.access_token)).code).toBe('ROLE_NOT_ALLOWED');
  });
  it('signing out ends this session, or all of them', async () => {
    const x = await p.person();
    h.clock.advance(MINUTE);
    const other = (await p.signIn(x.phone)).body.session;
    expect((await p.post('/v1/auth/logout', {}, x.token)).status).toBe(200);
    expect([await h.ctx.ports.sessions.verify(x.token), (await h.ctx.ports.sessions.verify(other.access_token))?.actor.id]).toEqual([null, x.id]);
    // A session that has ended can't be used to end the rest.
    await p.post('/v1/auth/logout', { all_devices: true }, x.token);
    expect(await h.ctx.ports.sessions.verify(other.access_token)).not.toBeNull();
    await p.post('/v1/auth/logout', { all_devices: true }, other.access_token);
    expect(await h.ctx.ports.sessions.verify(other.access_token)).toBeNull();
    expect(await h.ctx.ports.sessions.isLive(claimsOf(other.access_token).sid)).toBe(false);
  });
});

describe('“This wasn’t me”', () => {
  const cases = async (id: string) => (await p.events('security.case_needed')).filter((e) => (e as { user_id?: string }).user_id === id);
  const status = async (id: string) => (await h.ctx.ports.identity.getUser(id))?.status;
  it('[FR-1.5] reporting a sign-in locks the account, ends every session and asks for a case, once', async () => {
    const x = await p.person();
    h.clock.advance(MINUTE);
    const thief = await p.signIn(x.phone);
    for (let i = 0; i < 2; i++) expect(await p.post('/v1/auth/not-me', { challenge_id: thief.challenge_id })).toMatchObject({ status: 202, body: { received: true } });
    expect(await status(x.id)).toBe('locked');
    expect(await h.ctx.ports.sessions.verify(thief.body.session.access_token)).toBeNull();
    expect(await cases(x.id)).toEqual([expect.objectContaining({ reason: 'not_me', source_id: thief.challenge_id })]);
    expect((await p.post('/v1/auth/refresh', { refresh_token: thief.body.session.refresh_token })).code).toBe('UNAUTHENTICATED');
  });
  it('[FR-1.5] a stranger who asks for a code to your number can’t lock you out with it', async () => {
    const x = await p.person();
    h.clock.advance(MINUTE);
    const asked = await p.askCode(x.phone); // the stranger sees challenge_id but not the message
    const answers = [
      await p.post('/v1/auth/not-me', { challenge_id: asked.challenge_id }), await p.post('/v1/auth/not-me', { challenge_id: asked.challenge_id, code: p.wrong(asked.code) }),
      await p.post('/v1/auth/not-me', { challenge_id: newId() }),
    ];
    for (const a of answers) expect([a.status, a.body]).toEqual([202, { received: true }]);
    expect([await status(x.id), await cases(x.id)]).toEqual(['active', []]);
    expect((await p.post('/v1/auth/not-me', { phone: x.phone })).code).toBe('VALIDATION_FAILED');
    // The owner has the message, so their report counts.
    await p.post('/v1/auth/not-me', { challenge_id: asked.challenge_id, code: asked.code });
    expect([await status(x.id), (await cases(x.id)).length]).toEqual(['locked', 1]);
  });
  it('[FR-1.5] a sign-in can be reported for seven days', async () => {
    const x = await p.person();
    h.clock.advance(MINUTE);
    const old = await p.signIn(x.phone);
    h.clock.advance(7 * DAYS);
    await p.post('/v1/auth/not-me', { challenge_id: old.challenge_id });
    expect(await status(x.id)).toBe('active');
  });
});

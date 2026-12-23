import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { StaffRole } from '../../src/contracts/index.js';
import { authModule } from '../../src/modules/auth/index.js';
import { matchTotp, newTotpSecret, stepAt, totpCode } from '../../src/modules/auth/totp.js';
import { hashSecret } from '../../src/platform/crypto/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { contractTests } from '../helpers/contract.js';
import { until, useHarness } from '../helpers/harness.js';
import { people } from '../helpers/people.js';

const h = useHarness({ http: true, workers: true, modules: [authModule], realSessions: true, env: { CONSOLE_URL: 'https://console.example.com' } });
const p = people(h);
const MINUTE = 60_000;
const PASSWORD = 'correct horse battery';
const A = '/v1/ops/auth';
interface Colleague { id: string; email: string; secret: string }
const colleague = async (roles: StaffRole[] = ['support'], enrolled = true): Promise<Colleague> => {
  const id = await h.make.staff(roles);
  const secret = newTotpSecret();
  await h.ctx.db.primary.update(schema.staffUsers).set({ passwordHash: await hashSecret(PASSWORD), ...(enrolled ? { totpSecretEnc: await h.ctx.crypto.encrypt(secret, 'staff-totp') } : {}) }).where(eq(schema.staffUsers.id, id));
  return { id, email: `${id}@example.com`, secret };
};
const now = (secret: string) => totpCode(secret, stepAt(h.clock.now()));
const badCode = (secret: string) => p.wrong(now(secret)) === totpCode(secret, stepAt(h.clock.now()) + 1) ? '000000' : p.wrong(now(secret));
const login = (c: { email: string }, password = PASSWORD) => p.post(`${A}/login`, { email: c.email, password });
const signIn = async (c: Colleague) => {
  const { body } = await login(c);
  const r = await p.post(`${A}/totp`, { login_token: body.login_token, code: now(c.secret) });
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return r.body as { access_token: string; refresh_token: string; session_expires_at: string };
};
const who = (token: string) => h.ctx.ports.sessions.verify(token);
const linkFor = async (c: Colleague, count = 1) => {
  const mine = () => [...h.email.sent.values()].filter((m) => m.to === c.email);
  await until(() => mine().length >= count);
  return (mine().at(-1)!.data.link as string).split('#token=')[1]!;
};

describe('the authenticator', () => {
  it('matches the RFC 6238 test values', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']] as const) expect(totpCode(secret, Math.floor(seconds / 30))).toBe(code);
    const at = h.clock.now();
    const step = stepAt(at);
    expect([-2, -1, 0, 1, 2].map((d) => matchTotp(secret, totpCode(secret, step + d), at) !== null)).toEqual([false, true, true, true, false]);
  });
});

describe('staff sign-in', () => {
  it('[R20] needs the password and then the authenticator, and gives a 12-hour session', async () => {
    const c = await colleague(['listing_reviewer', 'support']);
    const s = await signIn(c);
    expect((await who(s.access_token))?.actor).toMatchObject({ type: 'staff', id: c.id, roles: ['listing_reviewer', 'support'] });
    expect(new Date(s.session_expires_at).getTime() - h.clock.now().getTime()).toBe(12 * 60 * MINUTE);
    expect((await p.get('/v1/ops/verifications', s.access_token)).status).toBe(200);
    // A staff token is no use in the app, and the other way round.
    expect((await p.get('/v1/me', s.access_token)).code).toBe('ROLE_NOT_ALLOWED');
    expect((await p.get('/v1/ops/verifications', (await p.person()).token)).code).toBe('ROLE_NOT_ALLOWED');
  });
  it('the first sign-in enrols an authenticator, kept only once a code from it works', async () => {
    const c = await colleague(['support'], false);
    const first = await login(c);
    expect(first.body.enrolment.uri).toContain(`secret=${first.body.enrolment.secret}`);
    const stored = async () => (await h.ctx.db.primary.select().from(schema.staffUsers).where(eq(schema.staffUsers.id, c.id)))[0]!.totpSecretEnc;
    expect((await p.post(`${A}/totp`, { login_token: first.body.login_token, code: badCode(first.body.enrolment.secret) })).code).toBe('OTP_INVALID');
    expect(await stored()).toBeNull();
    const second = await login(c);
    expect((await p.post(`${A}/totp`, { login_token: first.body.login_token, code: now(first.body.enrolment.secret) })).status).toBe(200);
    expect((await stored())!.includes(first.body.enrolment.secret)).toBe(false);
    // The other unfinished enrolment is dead, and nobody is offered a new one.
    h.clock.advance(MINUTE);
    expect((await p.post(`${A}/totp`, { login_token: second.body.login_token, code: now(second.body.enrolment.secret) })).code).toBe('UNAUTHENTICATED');
    expect((await login(c)).body.enrolment).toBeNull();
  });
  it('[R20] a wrong password, an unknown email and a disabled account look the same', async () => {
    const [c, off, blank] = [await colleague(), await colleague(), await h.make.staff()];
    await h.ctx.db.primary.update(schema.staffUsers).set({ status: 'disabled' }).where(eq(schema.staffUsers.id, off.id));
    const answers = [await login(c, 'wrong password!'), await login({ email: 'nobody@example.com' }), await login(off), await login({ email: `${blank}@example.com` })];
    for (const a of answers) { expect([a.status, a.code]).toEqual([401, 'UNAUTHENTICATED']); expect(a.body.error.details).toEqual({}); }
  });
  it('[ERR SIGN_IN_PAUSED] five wrong passwords or codes pause it, even when sent together', async () => {
    const [c, e] = [await colleague(), await colleague()];
    const wrong = await Promise.all(Array.from({ length: 8 }, () => login(c, 'wrong password!')));
    expect(wrong.filter((r) => r.code === 'UNAUTHENTICATED')).toHaveLength(4);
    expect((await login(c)).code).toBe('SIGN_IN_PAUSED');
    const { body } = await login(e);
    const codes = await Promise.all(Array.from({ length: 8 }, () => p.post(`${A}/totp`, { login_token: body.login_token, code: badCode(e.secret) })));
    expect(codes.filter((r) => r.code === 'OTP_INVALID')).toHaveLength(4);
    expect((await p.post(`${A}/totp`, { login_token: body.login_token, code: now(e.secret) })).code).toBe('SIGN_IN_PAUSED');
    h.clock.advance(30 * MINUTE);
    await signIn(c);
    await signIn(e);
  });
  it('[ERR OTP_INVALID] a code works once, and a login token lasts five minutes', async () => {
    const c = await colleague();
    await signIn(c);
    const { body } = await login(c);
    expect((await p.post(`${A}/totp`, { login_token: body.login_token, code: now(c.secret) })).code).toBe('OTP_INVALID');
    h.clock.advance(5 * MINUTE);
    expect((await p.post(`${A}/totp`, { login_token: body.login_token, code: now(c.secret) })).code).toBe('UNAUTHENTICATED');
    expect((await p.post(`${A}/totp`, { login_token: 'x'.repeat(60), code: now(c.secret) })).code).toBe('UNAUTHENTICATED');
  });
  it('ends after 30 idle minutes, or 12 hours whatever happens', async () => {
    const c = await colleague();
    const idle = await signIn(c);
    h.clock.advance(30 * MINUTE);
    expect((await p.post(`${A}/refresh`, { refresh_token: idle.refresh_token })).code).toBe('UNAUTHENTICATED');
    let s = await signIn(c);
    for (let i = 0; i < 35; i++) { h.clock.advance(20 * MINUTE); s = (await p.post(`${A}/refresh`, { refresh_token: s.refresh_token })).body; expect(s.access_token, `refresh ${i}`).toBeTruthy(); }
    h.clock.advance(20 * MINUTE);
    expect((await p.post(`${A}/refresh`, { refresh_token: s.refresh_token })).code).toBe('UNAUTHENTICATED');
  });
  it('reusing a refresh token ends the session; roles and status apply at once', async () => {
    const c = await colleague(['admin']);
    const s = await signIn(c);
    await h.ctx.db.primary.update(schema.staffUsers).set({ roles: ['support'] }).where(eq(schema.staffUsers.id, c.id));
    expect((await who(s.access_token))?.actor).toMatchObject({ roles: ['support'] });
    const next = (await p.post(`${A}/refresh`, { refresh_token: s.refresh_token })).body;
    expect((await p.post(`${A}/refresh`, { refresh_token: s.refresh_token })).code).toBe('UNAUTHENTICATED');
    expect(await who(next.access_token)).toBeNull();
    h.clock.advance(MINUTE);
    const again = await signIn(c);
    await h.ctx.db.primary.update(schema.staffUsers).set({ status: 'disabled' }).where(eq(schema.staffUsers.id, c.id));
    expect(await who(again.access_token)).toBeNull();
  });
});

describe('password reset', () => {
  const ask = (email: string) => p.post(`${A}/password-reset`, { email });
  const use = (token: string, totp_code?: string, password = 'a brand new password') => p.post(`${A}/password-reset`, { token, password, ...(totp_code ? { totp_code } : {}) });
  it('emails a link that needs the authenticator too, works once and ends every session', async () => {
    const c = await colleague();
    const s = await signIn(c);
    h.clock.advance(MINUTE);
    expect(await ask(c.email)).toMatchObject({ status: 202, body: { status: 'sent_if_known' } });
    const token = await linkFor(c);
    expect((await use(token)).body.error.details).toEqual({ fields: { totp_code: 'required' } });
    expect((await use(token, badCode(c.secret))).code).toBe('OTP_INVALID');
    expect((await use(token, now(c.secret), 'short')).code).toBe('VALIDATION_FAILED');
    expect((await use(token, now(c.secret))).body).toEqual({ status: 'changed' });
    expect(await who(s.access_token)).toBeNull();
    h.clock.advance(MINUTE);
    expect((await use(token, now(c.secret))).code).toBe('UNAUTHENTICATED');
    expect((await login(c)).code).toBe('UNAUTHENTICATED');
    expect((await login(c, 'a brand new password')).status).toBe(200);
  });
  it('the link lasts 30 minutes, and an unknown address gets the same answer and no email', async () => {
    const c = await colleague();
    await ask(c.email);
    const token = await linkFor(c);
    const before = h.email.sent.size;
    expect(await ask('nobody@example.com')).toMatchObject({ status: 202, body: { status: 'sent_if_known' } });
    h.clock.advance(30 * MINUTE);
    expect((await use(token, now(c.secret))).code).toBe('UNAUTHENTICATED');
    expect(h.email.sent.size).toBe(before);
    expect(JSON.stringify(await h.ctx.db.primary.select().from(schema.staffPasswordResets))).not.toContain(token);
  });
  it('sends one person at most three an hour', async () => {
    const c = await colleague();
    for (let i = 0; i < 5; i++) await ask(c.email);
    await linkFor(c, 3);
    await new Promise((r) => setTimeout(r, 300));
    expect([...h.email.sent.values()].filter((m) => m.to === c.email)).toHaveLength(3);
  });
});

describe('a lost authenticator', () => {
  const ask = (token: string, staff_id: string) => p.post(`${A}/totp-resets`, { staff_id, reason: 'Phone was stolen' }, token);
  const approve = (token: string, id: string) => p.post(`${A}/totp-resets/${id}/approve`, {}, token);
  it('takes two different admins, then a new password and a new enrolment', async () => {
    const [one, two, c] = [await colleague(['admin']), await colleague(['admin']), await colleague()];
    const [first, second] = [(await signIn(one)).access_token, (await signIn(two)).access_token];
    const s = await signIn(c);
    const { body } = await ask(first, c.id);
    expect((await ask(second, c.id)).code).toBe('STATE_CHANGED');
    expect((await approve(first, body.id)).code).toBe('ROLE_NOT_ALLOWED'); // not the one who asked
    expect(await who(s.access_token)).not.toBeNull();
    expect((await approve(second, body.id)).body).toEqual({ status: 'approved' });
    expect((await approve(second, body.id)).code).toBe('STATE_CHANGED');
    expect(await who(s.access_token)).toBeNull();
    expect((await login(c)).code).toBe('UNAUTHENTICATED'); // the old password can't be used to enrol another phone
    expect((await p.post(`${A}/password-reset`, { token: await linkFor(c), password: 'a brand new password' })).status).toBe(200);
    expect((await login(c, 'a brand new password')).body.enrolment.secret).not.toBe(c.secret);
    const log = JSON.stringify((await h.ctx.db.primary.execute(sql`SELECT * FROM ops.audit_log`)).rows);
    for (const action of ['staff.totp_reset_requested', 'staff.totp_reset', 'staff.signed_in', 'denied:staff.reset_totp']) expect(log).toContain(action);
  });
  it('[ERR ROLE_NOT_ALLOWED] nobody can ask for or approve their own, and a request lapses after a day', async () => {
    const [one, two] = [await colleague(['admin']), await colleague(['admin'])];
    const [first, second] = [(await signIn(one)).access_token, (await signIn(two)).access_token];
    expect((await ask(first, one.id)).code).toBe('ROLE_NOT_ALLOWED');
    const about = await ask(first, two.id);
    expect((await approve(second, about.body.id)).code).toBe('ROLE_NOT_ALLOWED');
    h.clock.advance(24 * 60 * MINUTE);
    const three = await colleague(['admin']);
    expect((await approve((await signIn(three)).access_token, about.body.id)).code).toBe('STATE_CHANGED');
    expect((await ask((await signIn(one)).access_token, two.id)).status).toBe(201);
  });
});

describe('contracts', () => {
  const token = async (roles: StaffRole[] = ['admin']) => (await signIn(await colleague(roles))).access_token;
  const body = async () => ({ staff_id: (await colleague()).id, reason: 'Phone was lost' });
  contractTests(h, `POST ${A}/logout`, {
    method: 'POST', happy: async () => ({ url: `${A}/logout`, body: {}, status: 200, token: await token(['support']), headers: { 'idempotency-key': crypto.randomUUID() } }),
    wrongRole: async () => ({ url: `${A}/logout`, body: {}, token: (await p.person()).token, headers: { 'idempotency-key': crypto.randomUUID() } }), invalid: async () => ({ url: `${A}/logout`, body: { x: 1 }, token: await token(), headers: { 'idempotency-key': crypto.randomUUID() } }),
  });
  contractTests(h, `POST ${A}/totp-resets`, {
    method: 'POST', idempotent: { otherBody: { staff_id: newId(), reason: 'Something else' } }, happy: async () => ({ url: `${A}/totp-resets`, body: await body(), status: 201, token: await token() }),
    wrongRole: async () => ({ url: `${A}/totp-resets`, body: await body(), token: await token(['support', 'case_lead']) }), invalid: async () => ({ url: `${A}/totp-resets`, body: { staff_id: newId(), reason: '' }, token: await token() }),
    outsider: async () => ({ url: `${A}/totp-resets`, body: { staff_id: newId(), reason: 'Phone was lost' }, token: await token(), code: 'NOT_FOUND' }),
  });
  const asked = async () => `${A}/totp-resets/${(await p.post(`${A}/totp-resets`, await body(), await token())).body.id}/approve`;
  contractTests(h, `POST ${A}/totp-resets/{id}/approve`, {
    method: 'POST', happy: async () => ({ url: await asked(), body: {}, status: 200, token: await token(), headers: { 'idempotency-key': crypto.randomUUID() } }),
    wrongRole: async () => ({ url: await asked(), body: {}, token: await token(['support']), headers: { 'idempotency-key': crypto.randomUUID() } }),
    outsider: async () => ({ url: `${A}/totp-resets/${newId()}/approve`, body: {}, token: await token(), code: 'NOT_FOUND', headers: { 'idempotency-key': crypto.randomUUID() } }),
    invalid: async () => ({ url: await asked(), body: { x: 1 }, token: await token(), headers: { 'idempotency-key': crypto.randomUUID() } }),
  });
  it('approving twice with one key returns the first result', async () => {
    const [url, t, key] = [await asked(), await token(), crypto.randomUUID()];
    const [first, second] = [await p.post(url, {}, t, { key }), await p.post(url, {}, t, { key })];
    expect([second.status, second.body, second.headers['idempotency-replayed']]).toEqual([200, first.body, 'true']);
  });
  const calls: Record<string, () => Promise<{ body: object; other: object; bad: object; token?: string }>> = {
    login: async () => { const c = await colleague(); return { body: { email: c.email, password: PASSWORD }, other: { email: c.email, password: 'something else' }, bad: { email: 'x', password: PASSWORD } }; },
    totp: async () => { const c = await colleague(); const { login_token } = (await login(c)).body; return { body: { login_token, code: now(c.secret) }, other: { login_token, code: '000000' }, bad: { login_token } }; },
    refresh: async () => ({ body: { refresh_token: (await signIn(await colleague())).refresh_token }, other: { refresh_token: 'y'.repeat(40) }, bad: {} }),
    'password-reset': async () => ({ body: { email: 'someone@example.com' }, other: { email: 'another@example.com' }, bad: { email: 'x' } }),
    logout: async () => ({ body: {}, other: { all: true }, bad: { all: true }, token: await token() }),
  };
  for (const [name, prepare] of Object.entries(calls)) {
    it(`POST ${A}/${name}: the same key and body returns the first result`, async () => {
      const c = await prepare();
      const key = crypto.randomUUID();
      const [first, second] = [await p.post(`${A}/${name}`, c.body, c.token, { key }), await p.post(`${A}/${name}`, c.body, c.token, { key })];
      expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
      expect([second.status, second.body, second.headers['idempotency-replayed']]).toEqual([first.status, first.body, 'true']);
    });
    it(`[ERR IDEMPOTENCY_CONFLICT][ERR VALIDATION_FAILED] POST ${A}/${name}: the same key with a different body is refused, and so is bad input`, async () => {
      const c = await prepare();
      const key = crypto.randomUUID();
      await p.post(`${A}/${name}`, c.body, c.token, { key });
      // logout takes no fields, so any other body is invalid before its key is looked at.
      expect((await p.post(`${A}/${name}`, c.other, c.token, { key })).code).toBe(name === 'logout' ? 'VALIDATION_FAILED' : 'IDEMPOTENCY_CONFLICT');
      expect((await p.post(`${A}/${name}`, c.bad, c.token)).code).toBe('VALIDATION_FAILED');
    });
  }
});

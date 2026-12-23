import { randomInt } from 'node:crypto';
import type { InjectOptions } from 'fastify';
import type { Role, Uuid } from '../../src/contracts/index.js';
import { schema } from '../../src/platform/db/index.js';
import type { ErrorBody } from '../../src/platform/errors/index.js';
import { newId } from '../../src/platform/ids.js';
import { bearer } from '../fakes/sessions.js';
import type { Harness } from './harness.js';

let n = randomInt(1_000_000);
/** +2348000xxxxxx: nobody can be reached on these. */
export const newPhone = () => `+2348000${String(++n % 1_000_000).padStart(6, '0')}`;
const anyIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
export interface Sent { status: number; body: any; headers: Record<string, unknown>; code?: string } // eslint-disable-line @typescript-eslint/no-explicit-any
export interface Person { id: Uuid; phone: string; token: string; refresh: string; device: Uuid; role: Role }

/** Drives the API the way the app does. Every call comes from a new address unless told otherwise. */
export const people = (h: Harness) => {
  const send = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, o: { body?: unknown; token?: string; key?: string; headers?: Record<string, string> } = {}): Promise<Sent> => {
    const r = await h.app.inject({
      method, url, headers: { 'x-forwarded-for': anyIp(), ...(o.token ? bearer(o.token) : {}), ...(method === 'POST' ? { 'idempotency-key': o.key ?? crypto.randomUUID() } : {}), ...o.headers },
      ...(o.body !== undefined ? { payload: o.body } : {}),
    } as InjectOptions);
    const body = r.body ? (r.json()) : null;
    return { status: r.statusCode, body, headers: r.headers, ...(r.statusCode >= 400 ? { code: (body as ErrorBody).error.code } : {}) };
  };
  const post = (url: string, body: unknown = {}, token?: string, more: { key?: string; headers?: Record<string, string> } = {}) => send('POST', url, { body, ...(token ? { token } : {}), ...more });
  /** The last code texted or spoken to a number. */
  const lastCode = (phone: string): string => /\d{6}/.exec(h.sms.sent.findLast((m) => m.to === phone)!.body)![0];
  const askCode = async (phone: string, device: Uuid = newId()) => {
    const r = await post('/v1/auth/otp', { phone, device_id: device });
    if (r.status !== 200) throw new Error(`no code: ${JSON.stringify(r.body)}`);
    return { challenge_id: r.body.challenge_id as Uuid, code: lastCode(phone) };
  };
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  const signIn = async (phone: string, device: Uuid = newId(), headers: Record<string, string> = {}) => {
    const c = await askCode(phone, device);
    return { ...(await post('/v1/auth/otp/verify', { ...c, device: { id: device, platform: 'android', app_version: '1.2.0' } }, undefined, { headers })), challenge_id: c.challenge_id };
  };
  /** A person who already has an account, signed in. */
  const person = async (role: Role | Role[] = 'renter', set: Partial<typeof schema.users.$inferInsert> = {}): Promise<Person> => {
    const phone = newPhone();
    const { enc, hash } = await h.ctx.crypto.encryptPhone(phone);
    const id = await h.make.user(role, { phoneEnc: enc, phoneHash: hash, firstName: 'Chidi', lastName: 'Okafor', termsVersion: '2026-01', privacyVersion: '2026-01', ...set });
    if ([role].flat().includes('agent')) await h.ctx.db.primary.insert(schema.agentProfiles).values({ userId: id });
    const device = newId();
    const r = await signIn(phone, device);
    if (r.body.status !== 'signed_in') throw new Error(JSON.stringify(r.body));
    return { id, phone, device, token: r.body.session.access_token, refresh: r.body.session.refresh_token, role: [role].flat()[0]! };
  };
  const stepUp = async (p: Person): Promise<Record<string, string>> => {
    const started = await post('/v1/auth/step-up', {}, p.token);
    const done = await post('/v1/auth/step-up', { challenge_id: started.body.challenge_id, code: lastCode(p.phone) }, p.token);
    return { 'x-step-up-token': done.body.step_up_token };
  };
  const checked = async (subjectId: Uuid, kind: string, set: Partial<typeof schema.verificationChecks.$inferInsert> = {}) => {
    const id = newId();
    await h.ctx.db.primary.insert(schema.verificationChecks).values({ id, subjectType: 'user', subjectId, kind, status: 'approved', checkedAt: h.clock.now(), createdAt: h.clock.now(), ...set });
    return id;
  };
  const events = async (type: string) => (await h.ctx.db.primary.select().from(schema.domainEvents)).filter((e) => e.type === type).map((e) => ({ ...(e.payload as Record<string, unknown>), audience: e.audience }));
  const webhook = (path: string, w: { raw: Buffer; headers: Headers }) =>
    h.app.inject({ method: 'POST', url: path, headers: { ...Object.fromEntries(w.headers), 'content-type': 'application/json' }, payload: w.raw });
  return {
    send, post, get: (url: string, token?: string) => send('GET', url, token ? { token } : {}), lastCode, askCode, wrong, signIn, person, stepUp, checked, events, webhook,
  };
};

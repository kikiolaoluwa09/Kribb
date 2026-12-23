import type { InjectOptions } from 'fastify';
import { expect, it } from 'vitest';
import type { ErrorBody } from '../../src/platform/errors/index.js';
import { bearer } from '../fakes/sessions.js';
import type { Harness } from './harness.js';

interface Call { url: string; headers?: Record<string, string>; body?: unknown }
export interface ContractSpec {
  tags?: string; method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** A valid call and its token. Runs after the harness has started. */
  happy: () => Promise<Call & { token: string; status: number }>;
  wrongRole?: () => Promise<Call & { token: string }>;
  /** Someone else's record: another user's ID, or a user with no part in the deal. */
  outsider?: () => Promise<Call & { token: string; code: 'NOT_A_PARTY' | 'NOT_FOUND' | 'MANDATE_SCOPE' }>;
  invalid?: () => Promise<Call & { token: string }>;
  /** For POSTs that change state. `emptyBody`: it takes no body, so the key is reused on another record instead. */
  idempotent?: { otherBody: unknown } | 'emptyBody';
}
const code = (r: { json(): unknown }) => (r.json() as ErrorBody).error.code;

/** The tests every endpoint needs (16.3, 16.4). */
export const contractTests = (h: Harness, name: string, s: ContractSpec): void => {
  const send = (c: Call & { token?: string }, headers: Record<string, string> = {}) => h.app.inject({
    method: s.method, url: c.url, headers: { ...(c.token ? bearer(c.token) : {}), ...(s.idempotent ? { 'idempotency-key': crypto.randomUUID() } : {}), ...c.headers, ...headers },
    ...(c.body !== undefined ? { payload: c.body } : {}),
  } as InjectOptions);
  const t = s.tags ? `${s.tags} ` : '';

  it(`${t}${name}: works for the right caller`, async () => { const c = await s.happy(); const r = await send(c); expect(r.statusCode, r.body).toBe(c.status); expect(r.headers['x-request-id']).toBeTruthy(); });
  it(`${t}[ERR UNAUTHENTICATED][R20] ${name}: needs a session`, async () => {
    const { url, headers, body } = await s.happy();
    const r = await send({ url, ...(headers ? { headers } : {}), body });
    expect([r.statusCode, code(r)]).toEqual([401, 'UNAUTHENTICATED']);
  });
  if (s.wrongRole) it(`${t}[ERR ROLE_NOT_ALLOWED] ${name}: refuses the wrong role`, async () => { const r = await send(await s.wrongRole!()); expect([r.statusCode, code(r)]).toEqual([403, 'ROLE_NOT_ALLOWED']); });
  if (s.outsider) it(`${t}${name}: refuses another person's ID`, async () => { const c = await s.outsider!(); expect(code(await send(c))).toBe(c.code); });
  if (s.invalid) it(`${t}[ERR VALIDATION_FAILED] ${name}: rejects bad input`, async () => { const r = await send(await s.invalid!()); expect([r.statusCode, code(r)]).toEqual([400, 'VALIDATION_FAILED']); });
  if (s.idempotent) {
    const other = (c: Call): Call => (s.idempotent === 'emptyBody' ? { ...c, url: c.url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, crypto.randomUUID()) } : { ...c, body: (s.idempotent as { otherBody: unknown }).otherBody });
    it(`${t}${name}: the same key and body returns the first result`, async () => {
      const c = await s.happy();
      const key = { 'idempotency-key': crypto.randomUUID() };
      const [first, second] = [await send(c, key), await send(c, key)];
      expect(second.statusCode).toBe(first.statusCode);
      expect(second.json()).toEqual(first.json());
      expect(second.headers['idempotency-replayed']).toBe('true');
    });
    it(`${t}[ERR IDEMPOTENCY_CONFLICT] ${name}: the same key with a different body is refused`, async () => {
      const c = await s.happy();
      const key = { 'idempotency-key': crypto.randomUUID() };
      await send(c, key);
      const r = await send({ ...c, ...other(c) }, key);
      expect([r.statusCode, code(r)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    });
  }
};

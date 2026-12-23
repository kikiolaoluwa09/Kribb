import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSmileId } from '../../src/adapters/identity/smile-id.js';
import { createTermii } from '../../src/adapters/sms/termii.js';
import { TestClock } from '../clock.js';

const clock = new TestClock();
let server: Server;
let base = '';
let calls: { path: string; body: Record<string, unknown> }[] = [];
let answer: { status: number; body: unknown } = { status: 200, body: {} };
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
      calls.push({ path: req.url!, body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> });
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { calls = []; answer = { status: 200, body: {} }; });

describe('the SMS provider', () => {
  const sms = () => createTermii({ apiKey: 'key', baseUrl: `${base}/`, senderId: 'Kribb', webhookSecret: 'hook', clock });
  const signed = (body: object | string) => { const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)); return [raw, new Headers({ 'x-termii-signature': createHmac('sha512', 'hook').update(raw).digest('hex') })] as const; };
  const report = (more: object = {}) => ({ message_id: '77', status: 'Message Failed', sent_at: '2026-12-14 09:00:00', receiver: '2348000000001', message: '123456 is your code', ...more });
  it('sends a text and places a call with the code', async () => {
    answer.body = { message_id: 77, balance: 5 };
    expect(await sms().send({ to: '+2348000000001', body: 'hello', idempotencyKey: 'k' })).toEqual({ ref: '77' });
    expect(calls[0]).toEqual({ path: '/api/sms/send', body: { api_key: 'key', to: '2348000000001', from: 'Kribb', sms: 'hello', type: 'plain', channel: 'dnd' } });
    answer.body = { pinId: 'p1' };
    expect(await sms().sendVoiceOtp({ to: '+2348000000001', code: '123456', idempotencyKey: 'k' })).toEqual({ ref: 'p1' });
    expect(calls[1]).toMatchObject({ path: '/api/sms/otp/call', body: { phone_number: '2348000000001', code: '123456' } });
  });
  it('says whether a failed send may have gone out, without quoting it', async () => {
    for (const [status, body, kind, outcomeUnknown] of [[400, {}, 'rejected', false], [429, {}, 'unavailable', false], [500, {}, 'unavailable', true], [200, { nope: 1 }, 'unavailable', true]] as const) {
      answer = { status, body };
      const e = await sms().send({ to: '+2348000000001', body: 'secret text', idempotencyKey: 'k' }).catch((x: unknown) => x as Error);
      expect(e).toMatchObject({ kind, outcomeUnknown });
      expect(JSON.stringify([(e as Error).message, String((e as Error).cause)])).not.toMatch(/secret|2348/);
    }
    const gone = createServer();
    await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
    const { port } = gone.address() as AddressInfo;
    await new Promise((r) => gone.close(r));
    const closed = createTermii({ apiKey: 'key', baseUrl: `http://127.0.0.1:${port}`, senderId: 'K', webhookSecret: 'hook', clock });
    await expect(closed.send({ to: '+2348000000001', body: 'x', idempotencyKey: 'k' })).rejects.toMatchObject({ outcomeUnknown: false });
  });
  it('reads a signed report and keeps only its reference', () => {
    const e = sms().verifyWebhook(...signed(report()));
    expect(e).toMatchObject({ type: 'sms.failed', data: { ref: '77' } });
    expect(JSON.stringify(e)).not.toMatch(/2348|123456/);
    expect(sms().verifyWebhook(...signed(report({ status: 'Delivered' }))).type).toBe('sms.delivered');
    expect(sms().verifyWebhook(...signed(report({ status: 'Something new' }))).type).toBe('sms.progress');
  });
  it('refuses a bad signature, an old report and nonsense', () => {
    const [raw] = signed(report());
    expect(() => sms().verifyWebhook(raw, new Headers({ 'x-termii-signature': 'ab' }))).toThrow(expect.objectContaining({ reason: 'bad_signature' }));
    expect(() => sms().verifyWebhook(raw, new Headers())).toThrow(expect.objectContaining({ reason: 'bad_signature' }));
    expect(() => sms().verifyWebhook(...signed(report({ sent_at: '2026-12-12 09:00:00' })))).toThrow(expect.objectContaining({ reason: 'stale' }));
    for (const body of ['not json', '{}', report({ sent_at: 'soon' })]) expect(() => sms().verifyWebhook(...signed(body))).toThrow(expect.objectContaining({ reason: 'malformed' }));
  });
});

describe('the identity provider', () => {
  const identity = () => createSmileId({ apiKey: 'key', partnerId: '042', baseUrl: base, callbackUrl: 'https://api.example.com/webhooks/identity', clock });
  const sign = (timestamp = clock.now().toISOString()) => ({ timestamp, signature: createHmac('sha256', 'key').update(timestamp).update('042').update('sid_request').digest('base64') });
  const start = { userId: 'our-user-id', idType: 'nin', firstName: 'Chidi', lastName: 'Okafor' } as const;
  const job = (result: object, more: object = {}) => ({ ...sign(), job_complete: true, job_success: true, result, ...more });
  const read = async (result: object, more: object = {}) => { answer = { status: 200, body: job(result, more) }; return identity().getResult('person.job'); };
  const body = (more: object = {}) => Buffer.from(JSON.stringify({ ...sign(), ResultCode: '0810', PartnerParams: { user_id: 'person', job_id: 'job' }, IDNumber: '12345678901', DOB: '1990-04-03', FullName: 'Chidi Okafor', ...more }));

  it('starts a session under a made-up ID, and a selfie match under the same one', async () => {
    answer.body = { token: 't1' };
    const first = await identity().startSession(start);
    expect(first.sessionToken).toBe('t1');
    expect(JSON.stringify(calls[0])).not.toMatch(/our-user-id|Chidi|Okafor/);
    const second = await identity().startSelfieMatch({ userId: 'our-user-id', originalRef: first.ref });
    expect(second.ref.split('.')[0]).toBe(first.ref.split('.')[0]);
    expect(calls.map((c) => c.body.product)).toEqual(['biometric_kyc', 'authentication']);
  });
  it('approves only on codes it knows', async () => {
    expect(await read({ ResultCode: '0810', FullName: 'CHIDI OKAFOR', IDType: 'PASSPORT', ExpirationDate: '2030-01-31' })).toEqual({ status: 'approved', reason: null, method: 'passport', legalName: 'CHIDI OKAFOR', expiresOn: '2030-01-31' });
    for (const code of ['1210', '9999', '0811', '']) expect((await read({ ResultCode: code, FullName: 'X' })).status, code).toBe('failed');
    expect((await read({ ResultCode: '0810' }, { job_success: false })).status).toBe('failed');
    expect((await read({ ResultCode: '0822' })).status).toBe('pending');
    expect((await read({}, { job_complete: false })).status).toBe('pending');
  });
  it('gives each failure its reason', async () => {
    const reason = async (Actions: object) => (await read({ ResultCode: '0811', Actions })).reason;
    expect(await reason({ Liveness_Check: 'Failed' })).toBe('blurry_photo');
    expect(await reason({ Selfie_To_ID_Authority_Compare: 'Failed' })).toBe('selfie_mismatch');
    expect(await reason({ Names: 'Failed' })).toBe('name_mismatch');
    expect(await reason({})).toBe('not_accepted');
  });
  it('does not trust an unsigned or old answer', async () => {
    await expect(read({ ResultCode: '0810' }, { signature: 'AAAA' })).rejects.toMatchObject({ provider: 'identity' });
    await expect(read({ ResultCode: '0810' }, sign('2026-12-13T09:00:00.000Z'))).rejects.toMatchObject({ provider: 'identity' });
  });
  it('takes only the reference from a callback', () => {
    const e = identity().verifyWebhook(body(), new Headers());
    expect(e.data).toEqual({ ref: 'person.job' });
    expect(JSON.stringify(e)).not.toMatch(/12345678901|1990|Okafor/);
    expect(() => identity().verifyWebhook(body({ signature: 'AAAA' }), new Headers())).toThrow(expect.objectContaining({ reason: 'bad_signature' }));
    expect(() => identity().verifyWebhook(body(sign('2026-12-14T08:00:00.000Z')), new Headers())).toThrow(expect.objectContaining({ reason: 'stale' }));
    for (const raw of ['nope', '{}']) expect(() => identity().verifyWebhook(Buffer.from(raw), new Headers())).toThrow(expect.objectContaining({ reason: 'malformed' }));
  });
});

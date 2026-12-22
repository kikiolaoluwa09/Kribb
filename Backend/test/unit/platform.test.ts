import { createServer } from 'node:net';
import { Writable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { createClamAv } from '../../src/adapters/scanner/clamav.js';
import { redact } from '../../src/platform/audit/index.js';
import { loadEnv } from '../../src/platform/config/env.js';
import { createCrypto, hashSecret, localKeyWrapper, maskPhone, toE164, verifySecret } from '../../src/platform/crypto/index.js';
import { AppError, ERROR_CATALOGUE, errorBody, fail } from '../../src/platform/errors/index.js';
import { createLogger, errorFields, pseudonym } from '../../src/platform/logger/index.js';
import { kobo, naira } from '../../src/platform/money/index.js';
import { renderPdf } from '../../src/platform/pdf/index.js';
import { FakeStorage } from '../../src/platform/storage/fake.js';
import { createS3Storage } from '../../src/platform/storage/index.js';
import { scrubSentryEvent } from '../../src/platform/telemetry/index.js';

const wrapper = (byte = 1) => localKeyWrapper(Buffer.alloc(32, byte), 'test');
const crypto1 = createCrypto(wrapper(), Buffer.alloc(32, 9));

describe('crypto', () => {
  it('encrypts phones so equal numbers differ, and hashes them so they match', async () => {
    const [a, b] = await Promise.all([crypto1.encryptPhone('0800 000 0099'), crypto1.encryptPhone('+2348000000099')]);
    expect(a.enc.equals(b.enc)).toBe(false);
    expect(a.hash.equals(b.hash)).toBe(true);
    expect(a.enc.includes('8000000099')).toBe(false);
    expect(await crypto1.decryptPhone(a.enc)).toBe('+2348000000099');
  });
  it('fails on a changed envelope, the wrong key or the wrong purpose', async () => {
    const { enc } = await crypto1.encryptPhone('08000000099');
    const changed = Buffer.from(enc);
    changed[changed.length - 1]! ^= 1;
    await expect(crypto1.decryptPhone(changed)).rejects.toThrow();
    await expect(createCrypto(wrapper(2), Buffer.alloc(32, 9)).decryptPhone(enc)).rejects.toThrow();
    await expect(crypto1.decrypt(enc, 'totp')).rejects.toThrow();
  });
  it('only takes Nigerian mobile numbers', () => {
    expect(toE164('234 800 000 0099')).toBe('+2348000000099');
    expect(maskPhone('+2348000000099')).toBe('0800 ••• 0099');
    for (const bad of ['0123', '+447700900000', '080000000998', '']) expect(() => toE164(bad)).toThrow(AppError);
  });
  it('hashes secrets with Argon2id', async () => {
    const h = await hashSecret('123456');
    expect(h).toMatch(/^\$argon2id\$/);
    expect(await verifySecret(h, '123456')).toBe(true);
    expect(await verifySecret(h, '000000')).toBe(false);
    expect(await verifySecret('garbage', '123456')).toBe(false);
  });
});

describe('what leaves the process', () => {
  it('redacts personal and private values from audit rows', () => {
    expect(redact({
      status: 'live', phone_e164: '+2348000000099', addressLine: '1 Example Close', privateMinimum: 5, private_minimum: 5, bank_code: '058', account_last4: '1234',
      nested: [{ push_token: 'x', note: 'call me on 0800 000 0099 or pay 0123456789' }], enc: Buffer.from('a'), amount: 240_000_000, account_number: null,
    })).toEqual({
      status: 'live', phone_e164: '[redacted]', addressLine: '[redacted]', privateMinimum: '[redacted]', private_minimum: '[redacted]', bank_code: '[redacted]', account_last4: '[redacted]',
      nested: [{ push_token: '[redacted]', note: 'call me on [redacted] or pay [redacted]' }], enc: '[redacted]', amount: 240_000_000, account_number: null,
    });
  });
  it('keeps IDs readable in audit rows', () => {
    const id = '01900000-0000-7000-8000-000000000001';
    expect(redact({ id })).toEqual({ id });
  });
  it('logs only allow-listed fields', () => {
    let out = '';
    const log = createLogger('info', new Writable({ write(chunk: Buffer, _e, done) { out += chunk.toString(); done(); } }));
    log.info('request', { status: 200, body: 'secret', phone: '0803' });
    log.debug('hidden');
    expect(JSON.parse(out)).toMatchObject({ level: 'info', msg: 'request', status: 200 });
    expect(out).not.toMatch(/secret|0803/);
  });
  it('logs where an error happened but not its message', () => {
    expect(JSON.stringify(errorFields(new Error('duplicate key (phone)=(0803)')))).not.toContain('0803');
    expect(errorFields('text')).toEqual({ error_name: 'string' });
    expect(pseudonym(crypto1, 'user-1')).toMatch(/^[0-9a-f]{16}$/);
  });
  it('sends Sentry only the type and stack', () => {
    const e = scrubSentryEvent({ message: 'm', user: { id: 'u' }, request: { url: '/x' }, breadcrumbs: [], extra: { a: 1 }, exception: { values: [{ type: 'Error', value: '0803' }] } });
    expect(e).toEqual({ exception: { values: [{ type: 'Error' }] } });
  });
});

describe('errors', () => {
  // Status and body only. The rule that raises a feature's code is tested by the prompt that owns the feature.
  const CATALOGUE: [number, string][] = [
    [400, '[ERR VALIDATION_FAILED]'], [401, '[ERR UNAUTHENTICATED][ERR OTP_INVALID][ERR OTP_EXPIRED][ERR STEP_UP_REQUIRED]'], [402, '[ERR PLAN_REQUIRED]'],
    [403, '[ERR ROLE_NOT_ALLOWED][ERR NOT_A_PARTY][ERR MANDATE_SCOPE][ERR ONLY_LANDLORD_ACCEPTS][ERR ACCOUNT_SUSPENDED]'], [404, '[ERR NOT_FOUND]'],
    [409, '[ERR VERSION_CONFLICT][ERR STATE_CHANGED][ERR IDEMPOTENCY_CONFLICT][ERR DEAL_ALREADY_OPEN][ERR LISTING_HELD][ERR BID_NOT_ACTIVE][ERR TERMS_CHANGED][ERR CASE_OPEN]'],
    [410, '[ERR OFFER_EXPIRED][ERR MANDATE_OFFER_LAPSED]'],
    [422, '[ERR OFFER_BELOW_FLOOR][ERR SLOT_UNAVAILABLE][ERR LISTING_LIMIT_REACHED][ERR PHOTOS_REQUIRED][ERR PAYOUT_ACCOUNT_REQUIRED][ERR NAME_MISMATCH][ERR MOVE_IN_NOT_DUE][ERR REVIEW_NOT_ALLOWED][ERR NO_BOOST_CREDITS][ERR REVIEW_WINDOW_CLOSED]'],
    [423, '[ERR SIGN_IN_PAUSED]'], [426, '[ERR UPGRADE_REQUIRED]'], [429, '[ERR RATE_LIMITED]'], [500, '[ERR INTERNAL]'], [502, '[ERR PROVIDER_ERROR]'], [503, '[ERR PARTNER_UNAVAILABLE][ERR MAINTENANCE]'],
  ];
  const codesIn = (tags: string) => [...tags.matchAll(/ERR ([A-Z_]+)/g)].map((m) => m[1] as keyof typeof ERROR_CATALOGUE);
  for (const [status, tags] of CATALOGUE) {
    it(`${tags} answer with ${status} and the standard body`, () => {
      for (const code of codesIn(tags)) {
        const e = fail(code);
        expect(e.httpStatus).toBe(status);
        expect(errorBody(e, 'r1')).toEqual({ error: { code, message: ERROR_CATALOGUE[code][1], details: {}, request_id: 'r1' } });
      }
    });
  }
  it('has no code outside the spec’s table', () => expect(CATALOGUE.flatMap(([, tags]) => codesIn(tags)).sort()).toEqual(Object.keys(ERROR_CATALOGUE).sort()));
});

describe('environment', () => {
  const base = { DATABASE_URL: 'postgres://a/b', REDIS_URL: 'redis://a', LOOKUP_HMAC_KEY: Buffer.alloc(32).toString('base64') };
  it('names what is wrong without repeating the value', () => {
    expect(() => loadEnv({ ...base, LOOKUP_HMAC_KEY: 'hunter2', LOCAL_MASTER_KEY: 'x' })).toThrow(/^(?!.*hunter2).*LOOKUP_HMAC_KEY/);
    expect(() => loadEnv(base)).toThrow(/LOCAL_MASTER_KEY/);
  });
  it('refuses local keys and the fake partner in production', () => {
    expect(() => loadEnv({ ...base, APP_ENV: 'production', LOCAL_MASTER_KEY: 'x' })).toThrow(/LOCAL_MASTER_KEY.*PAYMENT_PARTNER_MODE/s);
  });
});

describe('PDF', () => {
  it('renders each template, and the same data gives the same file', async () => {
    const data = {
      reference: 'KRB-2026-000001', issuedAt: new Date('2026-12-14T09:00:00Z'), details: [{ label: 'Renter', value: 'Chidi Okafor' }],
      lines: [{ label: 'Annual rent', amount: naira(2_400_000) }, { label: 'Landlord fee', amount: kobo(-3_600_000), note: '1.5%' }], total: { label: 'Total', amount: naira(2_788_000) },
      paragraphs: Array.from({ length: 40 }, (_, i) => ({ heading: `Clause ${i + 1}`, text: 'The renter agrees to keep the home in good order. '.repeat(4) })),
    };
    const [a, b] = await Promise.all([renderPdf('agreement', data), renderPdf('agreement', data)]);
    expect(a.subarray(0, 5).toString()).toBe('%PDF-');
    expect(a.equals(b)).toBe(true);
    expect((await renderPdf('receipt', { ...data, paragraphs: [] })).length).toBeGreaterThan(1000);
  });
});

describe('storage', () => {
  it('signs the size and type into an upload URL', async () => {
    const client = new S3Client({ region: 'af-south-1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });
    const s3 = createS3Storage({ region: 'af-south-1', publicBucket: 'pub', privateBucket: 'priv', client });
    const url = new URL(await s3.presignPut({ bucket: 'private', key: 'incoming/1', contentType: 'image/png', size: 10, ttlSeconds: 900 }));
    expect(url.host).toContain('priv');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(await s3.presignGet({ bucket: 'private', key: 'receipt/1.pdf', ttlSeconds: 60 })).toContain('X-Amz-Expires=60');
  });
  it('never treats a private key as public', async () => {
    const storage = new FakeStorage();
    await expect(storage.write({ bucket: 'public', key: 'evidence/1.jpg', body: Buffer.alloc(1), contentType: 'image/jpeg' })).rejects.toThrow();
  });
});

describe('ClamAV', () => {
  const scanWith = async (reply: string) => {
    let received = 0;
    const server = createServer((s) => { s.on('data', (d) => { received += d.length; if (d.subarray(-4).equals(Buffer.alloc(4))) s.end(reply); }); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const storage = new FakeStorage();
    await storage.write({ bucket: 'private', key: 'k', body: Buffer.alloc(100_000, 1), contentType: 'image/png' });
    const { port } = server.address() as { port: number };
    try { return [await createClamAv({ host: '127.0.0.1', port, storage }).scan('k'), received]; } finally { server.close(); }
  };
  it('streams the file and reads the verdict', async () => {
    expect(await scanWith('stream: OK\0')).toEqual(['clean', 10 + 100_000 + 8 + 4]);
    expect((await scanWith('stream: Eicar-Test-Signature FOUND\0'))[0]).toBe('infected');
  });
  it('never passes a file on an unclear answer', async () => {
    await expect(scanWith('INSTREAM size limit exceeded. ERROR\0')).rejects.toThrow(/scanner/);
    await expect(scanWith('')).rejects.toThrow(/scanner/);
  });
});

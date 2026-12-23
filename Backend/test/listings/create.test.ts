import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';
import { monthsBefore } from '../../src/modules/listings/documents.js';
import { newSlug, streetWords } from '../../src/modules/listings/text.js';
import { schema } from '../../src/platform/db/index.js';
import { until } from '../helpers/harness.js';
import { useHomes } from '../helpers/homes.js';

const t = useHomes();
const { h, p } = t;
beforeEach(() => { h.world.mandate = null; h.world.activeListings = []; h.world.openDeals = []; });
const metres = async (id: string) => (await h.ctx.db.primary.execute<{ d: number; lat: number; lng: number }>(sql`SELECT ST_Distance(pin, public_pin) AS d, ST_Y(public_pin::geometry) AS lat, ST_X(public_pin::geometry) AS lng FROM core.listings WHERE id = ${id}`)).rows[0]!;
const photoOf = async (token: string, id: string, media: string) => ((await t.get(token, id)).body.photos as { id: string; status: string; reason: string | null; urls: Record<string, string> | null }[]).find((x) => x.id === media)!;

describe('drafts', () => {
  it('[FR-3.1] saves an incomplete draft and fills it in later', async () => {
    const { token } = await t.landlord();
    const { body } = await p.post('/v1/listings', {}, token);
    expect(body).toMatchObject({ status: 'draft', version: 1 });
    const saved = await t.patch(token, body.id, { title: 'A small studio', bedrooms: 0, annual_rent: 90_000_000 });
    expect(saved.body).toMatchObject({ title: 'A small studio', bedrooms: 0, annual_rent: { amount: 90_000_000, display: '₦900,000' }, version: 2 });
  });
  it('[FR-3.1][ERR VALIDATION_FAILED] keeps to the limits on each field', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    for (const [field, value] of Object.entries({
      title: 'Flat', description: 'x'.repeat(2_001), bedrooms: 5, annual_rent: 150, features: ['helipad'], pin: { lat: 9.05, lng: 7.49 }, private_minimum: 250_000_000, area_id: crypto.randomUUID(), surprise: true,
    })) expect((await t.patch(token, id, { [field]: value })).code, field).toBe('VALIDATION_FAILED');
  });
  it('[R10] free text can’t carry a phone number, a link or the address itself', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    for (const description of ['Call 0803 123 4567', 'See www.example.com', 'You will find it at 14, Admiralty way.']) expect((await t.patch(token, id, { description })).code, description).toBe('VALIDATION_FAILED');
  });
  it('[ERR VERSION_CONFLICT] refuses a save over a newer version', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    await t.patch(token, id, { bathrooms: 1 }, 1);
    expect(await t.patch(token, id, { bathrooms: 3 }, 1)).toMatchObject({ status: 409, code: 'VERSION_CONFLICT', body: { error: { details: { current_version: 2 } } } });
  });
  it('[R9] leaves the private minimum out of what idempotency keeps, the audit log and events', async () => {
    const { id: owner, token } = await t.landlord();
    const id = await t.draft(token);
    await t.patch(token, id, { private_minimum: 222_222_200 });
    const dump = async (q: ReturnType<typeof sql>) => JSON.stringify((await h.ctx.db.primary.execute(q)).rows);
    const kept = await dump(sql`SELECT response FROM ops.idempotency_keys WHERE actor_id = ${owner}`) + await dump(sql`SELECT before, after, evidence FROM ${schema.auditLog} WHERE entity_id = ${id}`) + await dump(sql`SELECT payload FROM ops.domain_events WHERE aggregate_id = ${id}`);
    expect(kept).toContain(id);
    expect(kept).not.toMatch(/211111100|222222200|Admiralty/);
    expect((await t.get(token, id)).body.private_minimum.amount).toBe(222_222_200);
  });
});

describe('the pin', () => {
  it('[R10][FR-3.4] stores one offset of about 300 m, and makes a new one only when the pin moves', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    const first = await metres(id);
    expect(first.d).toBeGreaterThan(245); expect(first.d).toBeLessThan(355);
    await t.patch(token, id, { title: 'Another title', pin: { lat: 6.4478, lng: 3.4723 } });
    expect(await metres(id)).toEqual(first);
    await t.patch(token, id, { pin: { lat: 6.4479, lng: 3.4723 } });
    expect((await metres(id)).lat).not.toBe(first.lat);
  });
  it('takes the pin while maps are down, and looks the address up later', async () => {
    const { token } = await t.landlord();
    const waiting = async () => (await h.ctx.db.primary.select({ id: schema.listings.id }).from(schema.listings).where(eq(schema.listings.geocodeStatus, 'pending'))).length;
    await t.services().drafts.locateWaiting(); // earlier tests' homes, so only this one fails
    await until(async () => (await waiting()) === 0);
    await t.settled();
    t.maps.down = true;
    const id = await t.draft(token);
    const before = t.maps.tries;
    await until(() => t.maps.tries > before); // three tries, then it gives up until the hourly job
    await until(async () => { const { tries } = t.maps; await new Promise((r) => setTimeout(r, 1_100)); return t.maps.tries === tries; });
    expect(await t.row(id)).toMatchObject({ geocodeStatus: 'pending' });
    t.maps.down = false;
    await t.services().drafts.locateWaiting();
    await until(async () => (await t.row(id)).geocodeStatus === 'done');
    const row = await t.row(id);
    expect(row.geocodeDistanceM).toBe(0);
    expect(row.nearby[0]).toMatchObject({ name: 'Admiralty Way' });
  });
  it('[R10] keeps door numbers and unit names out of search text', () => {
    expect(streetWords('Flat 3B, 14 Admiralty Way, Block C')).toBe('Admiralty Way');
    expect(streetWords('No. 7 Chief Collins St')).toBe('Chief Collins St');
    expect(new Set(Array.from({ length: 200 }, newSlug)).size).toBe(200);
  });
});

describe('photos and video', () => {
  it('[FR-3.2] turns a JPEG into three WebP sizes without its GPS data', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    const withGps = await sharp(await t.photo(2_000, 1_500)).withExif({ IFD0: { Make: 'SecretMake' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '6/1 26/1 52/1' } }).jpeg().toBuffer();
    expect((await sharp(withGps).metadata()).exif?.includes('SecretMake')).toBe(true);
    const media = await t.send(token, id, { kind: 'photo', content_type: 'image/jpeg', room_label: 'Kitchen' }, withGps);
    expect((await photoOf(token, id, media)).status).toBe('uploading');
    expect((await p.send('PUT', `/v1/listings/${id}/media/order`, { token, body: { photos: [{ id: media }] } })).status).toBe(200);
    await until(async () => (await photoOf(token, id, media)).status === 'ready');
    const { urls } = await photoOf(token, id, media);
    const sizes = await Promise.all(Object.values(urls!).map(async (u) => { const file = h.storage.objects.get(u.replace(/^\//, ''))!; const m = await sharp(file.body).metadata(); return [m.format, m.width, m.exif]; }));
    expect(sizes).toEqual([['webp', 400, undefined], ['webp', 800, undefined], ['webp', 1600, undefined]]);
  });
  it('[FR-3.2] reads HEIC from an iPhone and drops its location', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    const media = await t.send(token, id, { kind: 'photo', content_type: 'image/heic', room_label: 'Lounge' }, readFileSync('test/fixtures/home.heic'));
    await p.send('PUT', `/v1/listings/${id}/media/order`, { token, body: { photos: [{ id: media }] } });
    await until(async () => (await photoOf(token, id, media)).status === 'ready');
    const file = h.storage.objects.get((await photoOf(token, id, media)).urls!['large']!.slice(1))!;
    const { data } = await sharp(file.body).raw().toBuffer({ resolveWithObject: true });
    expect(data[0]!).toBeGreaterThan(180); // the red corner is still top left
    expect(file.body.includes('SecretMake')).toBe(false);
  });
  it('[FR-3.2] refuses a file that is the wrong type, too small or infected', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    const eicar = Buffer.concat([await t.photo(), Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*')]);
    const png = await sharp(await t.photo()).png().toBuffer();
    const bad = await Promise.all([[png, 'wrong_type'], [await t.photo(1_000, 1_000), 'too_small'], [eicar, 'unsafe_file']].map(async ([bytes, reason]) => ({ reason, media: await t.send(token, id, { kind: 'photo', content_type: 'image/jpeg', room_label: 'Hall' }, bytes as Buffer) })));
    await p.send('PUT', `/v1/listings/${id}/media/order`, { token, body: { photos: bad.map((b) => ({ id: b.media })) } });
    for (const b of bad) { await until(async () => (await photoOf(token, id, b.media)).status === 'failed'); expect((await photoOf(token, id, b.media)).reason).toBe(b.reason); }
  });
  it('[ERR VALIDATION_FAILED] refuses an oversized or unlisted file before it is sent', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    const ask = (body: object) => p.post(`/v1/listings/${id}/media/upload-url`, body, token);
    for (const body of [
      { kind: 'photo', content_type: 'image/jpeg', size: 15 * 1024 * 1024 + 1, room_label: 'Hall' }, { kind: 'photo', content_type: 'image/gif', size: 10, room_label: 'Hall' }, { kind: 'photo', content_type: 'image/jpeg', size: 10 },
      { kind: 'video', content_type: 'video/mp4', size: 500 * 1024 * 1024 + 1 },
    ]) expect((await ask(body)).code).toBe('VALIDATION_FAILED');
  });
  it('[FR-3.3] the order must name every photo, and the first is the cover', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    const [a, b, c] = await t.readyPhotos(id, 3);
    const order = (ids: (string | undefined)[]) => p.send('PUT', `/v1/listings/${id}/media/order`, { token, body: { photos: ids.map((x) => ({ id: x })) } });
    expect((await order([c, a])).code).toBe('VALIDATION_FAILED');
    expect((await order([c, a, crypto.randomUUID()])).code).toBe('VALIDATION_FAILED');
    expect(((await order([c, a, b])).body.photos as { id: string }[]).map((x) => x.id)).toEqual([c, a, b]);
    expect((await p.send('DELETE', `/v1/listings/${id}/media/${c}`, { token })).status).toBe(204);
    expect(((await t.get(token, id)).body.photos as { id: string }[]).map((x) => x.id)).toEqual([a, b]);
  });
  it('[FR-3.3] takes one video of up to 3 minutes, and discards a longer one', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    const ask = () => p.post(`/v1/listings/${id}/media/upload-url`, { kind: 'video', content_type: 'video/quicktime', size: 1_000 }, token);
    const video = t.video;
    const long = (await ask()).body.media_id as string;
    await p.webhook('/webhooks/video', video().event('video.ready', { mediaId: long, assetRef: 'asset-long', durationS: 181, playbackUrl: 'https://video.fake/long.m3u8' }));
    expect((await t.get(token, id)).body.video).toMatchObject({ status: 'failed', reason: 'too_long', playback_url: null });
    await until(() => video().removed.includes('asset-long'));
    const good = (await ask()).body.media_id as string;
    const event = video().event('video.ready', { mediaId: good, assetRef: 'asset-1', durationS: 180, playbackUrl: 'https://video.fake/1.m3u8' });
    expect((await p.webhook('/webhooks/video', event)).statusCode).toBe(200);
    expect((await p.webhook('/webhooks/video', event)).statusCode).toBe(200); // the provider repeats itself
    expect((await t.get(token, id)).body.video).toMatchObject({ id: good, status: 'ready', duration_s: 180, playback_url: 'https://video.fake/1.m3u8' });
    expect((await ask()).code).toBe('VALIDATION_FAILED');
    expect((await p.webhook('/webhooks/video', { ...event, headers: new Headers() })).statusCode).toBe(401);
  });
});

describe('documents and submitting', () => {
  it('[FR-2.5][FR-3.5][FR-3.6] goes to review once photos, identity and three documents are in', async () => {
    const { id: owner, token } = await t.user('landlord');
    const id = await t.draft(token);
    const submit = () => p.post(`/v1/listings/${id}/submit`, {}, token);
    expect((await submit())).toMatchObject({ status: 422, code: 'PHOTOS_REQUIRED', body: { error: { details: { required: 5, ready: 0 } } } });
    await t.readyPhotos(id, 4);
    expect((await submit()).code).toBe('PHOTOS_REQUIRED');
    await t.readyPhotos(id, 1);
    expect((await submit()).body.error.details.fields).toEqual({ identity: 'not_checked_yet', 'documents.ownership': 'missing', 'documents.landlord_id': 'missing', 'documents.utility_bill': 'missing' });
    await t.approve({ type: 'user', id: owner }, 'identity');
    const pdf = Buffer.from('%PDF-1.4\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    for (const kind of ['ownership', 'landlord_id', 'utility_bill']) {
      const media_id = await t.send(token, id, { kind: 'document', content_type: 'application/pdf' }, pdf);
      const add = (issued_on?: string) => p.post(`/v1/listings/${id}/documents`, { kind, media_id, ...(issued_on ? { issued_on } : {}) }, token);
      if (kind === 'utility_bill') for (const bad of [undefined, '2026-09-13', '2027-01-01']) expect((await add(bad)).code).toBe('VALIDATION_FAILED');
      expect((await add('2026-09-14')).status).toBe(201);
    }
    await until(async () => ((await t.get(token, id)).body.documents as { state: string }[]).every((d) => d.state === 'in_review'));
    expect((await submit()).body).toMatchObject({ status: 'in_review' });
    const row = await t.row(id);
    expect(row.reviewDueAt!.getTime() - row.submittedAt!.getTime()).toBe(72 * 3_600_000);
    expect((await submit()).code).toBe('STATE_CHANGED');
    // The reviewer of documents finds them in the verification queue.
    const { token: staff } = await t.staff();
    const queue = await p.get('/v1/ops/verifications?kind=utility_bill', staff);
    expect(queue.body.data).toHaveLength(1);
    expect((await p.post(`/v1/ops/verifications/${queue.body.data[0].id}/approve`, {}, staff)).status).toBe(200);
    await until(async () => (await t.row(id)).checks.includes('utility_bill'));
  });
  it('[FR-3.5] a document is for the address it was handed in with', async () => {
    const { token } = await t.landlord();
    const id = await t.draft(token);
    await t.complete(id);
    await t.patch(token, id, { address_line: '15 Admiralty Way' });
    expect((await p.post(`/v1/listings/${id}/submit`, {}, token)).body.error.details.fields).toEqual({ 'documents.ownership': 'wrong_address', 'documents.utility_bill': 'wrong_address' });
  });
  it('[A19] a landlord whose plan includes it is reviewed within 48 hours', async () => {
    const { id: owner, token } = await t.landlord();
    t.shop.give(owner, 'fast_listing_review');
    const id = await t.draft(token);
    await t.complete(id);
    await p.post(`/v1/listings/${id}/submit`, {}, token);
    const row = await t.row(id);
    expect(row.reviewDueAt!.getTime() - row.submittedAt!.getTime()).toBe(48 * 3_600_000);
  });
  it('counts three months back to the end of a short month', () => {
    expect([monthsBefore('2026-12-14', 3), monthsBefore('2026-05-31', 3), monthsBefore('2026-02-10', 3)]).toEqual(['2026-09-14', '2026-02-28', '2025-11-10']);
  });
  it('only the landlord handles documents, and nobody else finds the draft', async () => {
    const [a, b, agent] = [await t.landlord(), await t.landlord(), await t.user('agent')];
    const id = await t.draft(a.token);
    t.mandate(id, a.id, agent.id);
    expect((await p.post(`/v1/listings/${id}/media/upload-url`, { kind: 'document', content_type: 'application/pdf', size: 10 }, agent.token)).code).toBe('ROLE_NOT_ALLOWED');
    expect((await t.get(b.token, id)).code).toBe('NOT_FOUND');
    const seen = (await t.get(agent.token, id)).body;
    expect(seen.address_line).toBe('14 Admiralty Way');
    expect(JSON.stringify(seen)).not.toMatch(/private_minimum|211111100|documents/);
    expect(await h.ctx.db.primary.select().from(schema.listingDocuments).where(eq(schema.listingDocuments.listingId, id))).toEqual([]);
  });
  it('[FR-1.7] finds an area by part of its name', async () => {
    const { token } = await t.user('renter');
    expect((await p.get('/v1/areas?q=lekki', token)).body.data[0].name).toMatch(/Lekki/);
  });
});

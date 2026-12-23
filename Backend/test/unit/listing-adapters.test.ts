import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGoogleMaps } from '../../src/adapters/maps/google.js';
import { createMux } from '../../src/adapters/video/mux.js';
import { TestClock } from '../clock.js';

const clock = new TestClock();
let server: Server;
let base = '';
let calls: { method: string; path: string; body: any; headers: IncomingHttpHeaders }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
let answer: { status: number; body: unknown } = { status: 200, body: {} };
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
      calls.push({ method: req.method!, path: req.url!, headers: req.headers, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null });
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.status === 204 ? undefined : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { calls = []; answer = { status: 200, body: {} }; });

describe('the map service', () => {
  const maps = () => createGoogleMaps({ apiKey: 'key', geocodeUrl: `${base}/geocode`, placesUrl: `${base}/places` });
  it('finds an address in Nigeria, or says there is none', async () => {
    answer.body = { status: 'OK', results: [{ geometry: { location: { lat: 6.44, lng: 3.47 } } }] };
    expect(await maps().geocode('14 Admiralty Way, Lekki')).toEqual({ lat: 6.44, lng: 3.47 });
    expect(new URL(calls[0]!.path, base).searchParams.get('components')).toBe('country:NG');
    answer.body = { status: 'ZERO_RESULTS', results: [] };
    expect(await maps().geocode('nowhere')).toBeNull();
  });
  it('treats an error inside a 200 as an error, without quoting the address or key', async () => {
    for (const [status, kind] of [['REQUEST_DENIED', 'rejected'], ['OVER_QUERY_LIMIT', 'unavailable']] as const) {
      answer.body = { status, results: [] };
      const e = await maps().geocode('14 Secret Street').catch((x: unknown) => x as Error);
      expect(e).toMatchObject({ provider: 'maps', kind });
      expect(`${(e as Error).message} ${String((e as Error).cause)}`).not.toMatch(/Secret|key=/);
    }
  });
  it('lists places nearby with their distance', async () => {
    answer.body = { places: [{ displayName: { text: 'Lekki Market' }, primaryType: 'market', location: { latitude: 6.45, longitude: 3.47 } }, { location: { latitude: 6.45, longitude: 3.47 } }] };
    expect(await maps().nearby({ lat: 6.44, lng: 3.47 })).toEqual([{ name: 'Lekki Market', kind: 'market', distanceM: 1_112 }]);
    expect(calls[0]).toMatchObject({ method: 'POST', headers: { 'x-goog-api-key': 'key' } });
  });
});

describe('the video service', () => {
  const video = () => createMux({ tokenId: 'id', tokenSecret: 'secret', webhookSecret: 'hook', baseUrl: `${base}/`, clock });
  const media = '01900000-0000-7000-8000-000000000001';
  const signed = (body: object | string, at = clock.now()) => {
    const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const t = Math.floor(at.getTime() / 1000);
    return [raw, new Headers({ 'mux-signature': `t=${t},v1=${createHmac('sha256', 'hook').update(`${t}.`).update(raw).digest('hex')}` })] as const;
  };
  it('asks for an upload link tagged with our ID', async () => {
    answer = { status: 201, body: { data: { id: 'up1', url: 'https://upload.example/1', status: 'waiting' } } };
    expect(await video().directUpload({ mediaId: media })).toEqual({ uploadUrl: 'https://upload.example/1', ref: 'up1' });
    expect(calls[0]).toMatchObject({ path: '/video/v1/uploads', headers: { authorization: `Basic ${Buffer.from('id:secret').toString('base64')}` }, body: { new_asset_settings: { passthrough: media, playback_policies: ['public'] } } });
  });
  it('reads a finished video in our own words', () => {
    const [raw, headers] = signed({ id: 'e1', type: 'video.asset.ready', data: { id: 'as1', status: 'ready', passthrough: media, duration: 61.2, playback_ids: [{ id: 'pb1', policy: 'public' }] } });
    expect(video().verifyWebhook(raw, headers)).toMatchObject({ eventId: 'e1', type: 'video.ready', data: { mediaId: media, assetRef: 'as1', durationS: 61.2, playbackUrl: 'https://stream.mux.com/pb1.m3u8' } });
    const type = (t: string, data: object) => video().verifyWebhook(...signed({ id: 'e', type: t, data }));
    expect(type('video.asset.errored', { id: 'as1', passthrough: media })).toMatchObject({ type: 'video.failed' });
    expect(type('video.upload.errored', { id: 'up1', new_asset_settings: { passthrough: media } })).toMatchObject({ type: 'video.failed', data: { mediaId: media, assetRef: null } });
    expect(type('video.asset.created', { id: 'as1' })).toMatchObject({ type: 'video.progress', data: { mediaId: null } });
  });
  it('refuses a forged, old or unreadable callback', () => {
    const [raw, headers] = signed({ id: 'e1', type: 'video.asset.ready', data: {} });
    expect(() => video().verifyWebhook(Buffer.concat([raw, Buffer.from(' ')]), headers)).toThrow(expect.objectContaining({ reason: 'bad_signature' }));
    expect(() => video().verifyWebhook(raw, new Headers())).toThrow(expect.objectContaining({ reason: 'bad_signature' }));
    expect(() => video().verifyWebhook(...signed({ id: 'e1', type: 'x', data: {} }, new Date(clock.now().getTime() - 3_600_000)))).toThrow(expect.objectContaining({ reason: 'stale' }));
    expect(() => video().verifyWebhook(...signed('{'))).toThrow(expect.objectContaining({ reason: 'malformed' }));
  });
  it('deletes a video, and copes with one already gone', async () => {
    answer = { status: 204, body: null };
    await video().remove('as1');
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/video/v1/assets/as1' });
    answer = { status: 404, body: {} };
    await video().remove('as1');
    answer = { status: 500, body: {} };
    await expect(video().remove('as1')).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

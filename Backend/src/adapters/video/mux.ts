import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { VideoEvent, VideoProvider } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { ProviderError } from '../guard.js';
import { callJson } from '../http.js';
import { SIGNATURE_MAX_AGE_MS, WebhookError } from '../webhook-signature.js';

const created = z.object({ data: z.object({ id: z.string(), url: z.url() }) });
const callback = z.object({
  id: z.string(), type: z.string(),
  data: z.object({
    id: z.string().optional(), passthrough: z.string().optional(), duration: z.number().optional(), playback_ids: z.array(z.object({ id: z.string() })).optional(),
    new_asset_settings: z.object({ passthrough: z.string().optional() }).optional(),
  }),
});
const TYPES: Record<string, string> = { 'video.asset.ready': 'video.ready', 'video.asset.errored': 'video.failed', 'video.upload.errored': 'video.failed', 'video.upload.cancelled': 'video.failed' };
const UPLOAD_SECONDS = 3_600;

/** Direct uploads: the app sends the file straight to the provider, which makes the streaming copies. */
export const createMux = (o: { tokenId: string; tokenSecret: string; webhookSecret: string; baseUrl?: string | undefined; clock: Clock }): VideoProvider => {
  const base = (o.baseUrl ?? 'https://api.mux.com').replace(/\/$/, '');
  const headers = { authorization: `Basic ${Buffer.from(`${o.tokenId}:${o.tokenSecret}`).toString('base64')}` };
  return {
    async directUpload({ mediaId }) {
      const r = await callJson('video', `${base}/video/v1/uploads`, { method: 'POST', headers, body: { cors_origin: '*', timeout: UPLOAD_SECONDS, new_asset_settings: { playback_policies: ['public'], passthrough: mediaId } } }, created);
      return { uploadUrl: r.data.url, ref: r.data.id };
    },
    async remove(assetRef) {
      let res: Response;
      try { res = await fetch(`${base}/video/v1/assets/${encodeURIComponent(assetRef)}`, { method: 'DELETE', headers, signal: AbortSignal.timeout(9_500) }); } catch { throw new ProviderError('video', 'unavailable', true); }
      if (res.status >= 500 || res.status === 429) throw new ProviderError('video', 'unavailable', true);
      if (!res.ok && res.status !== 404) throw new ProviderError('video', 'rejected', false);
    },
    /** Header: t=<seconds>,v1=<hex HMAC-SHA256 of "t.body">. */
    verifyWebhook(raw, h) {
      const parts = (h.get('mux-signature') ?? '').split(',').map((p) => p.trim().split('='));
      const t = parts.find(([k]) => k === 't')?.[1] ?? '';
      const expected = createHmac('sha256', o.webhookSecret).update(`${t}.`).update(raw).digest();
      const good = parts.filter(([k]) => k === 'v1').some(([, v]) => { const given = Buffer.from(v ?? '', 'hex'); return given.length === expected.length && timingSafeEqual(given, expected); });
      if (!/^\d+$/.test(t) || !good) throw new WebhookError('bad_signature');
      const signedAt = new Date(Number(t) * 1000);
      if (Math.abs(o.clock.now().getTime() - signedAt.getTime()) > SIGNATURE_MAX_AGE_MS) throw new WebhookError('stale');
      let json: unknown;
      try { json = JSON.parse(raw.toString('utf8')); } catch { throw new WebhookError('malformed'); }
      const parsed = callback.safeParse(json);
      if (!parsed.success) throw new WebhookError('malformed');
      const { id, type, data: d } = parsed.data;
      const asset = type.startsWith('video.asset.');
      const data: VideoEvent = {
        mediaId: z.uuid().safeParse(d.passthrough ?? d.new_asset_settings?.passthrough).data ?? null, assetRef: asset ? (d.id ?? null) : null,
        durationS: d.duration ?? null, playbackUrl: d.playback_ids?.[0] ? `https://stream.mux.com/${d.playback_ids[0].id}.m3u8` : null,
      };
      return { eventId: id, type: TYPES[type] ?? 'video.progress', signedAt, data };
    },
  };
};

import type { VideoEvent, VideoProvider } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { signWebhook, verifySignedWebhook } from '../webhook-signature.js';

export class FakeVideo implements VideoProvider {
  readonly removed: string[] = [];
  constructor(private readonly clock: Clock, private readonly secret = 'fake-video-secret') {}
  async directUpload(i: { mediaId: string }) { return { uploadUrl: `https://video.fake/${i.mediaId}`, ref: `vid_${i.mediaId}` }; }
  async remove(assetRef: string) { this.removed.push(assetRef); }
  /** A signed callback, as the provider would send it. */
  event(type: 'video.ready' | 'video.failed', data: VideoEvent) {
    const raw = Buffer.from(JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type, data }));
    return { raw, headers: signWebhook(this.secret, raw, this.clock.now()) };
  }
  verifyWebhook(raw: Buffer, h: Headers) { return verifySignedWebhook(this.secret, raw, h, this.clock.now()); }
}

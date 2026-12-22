import type { VideoProvider } from '../../contracts/adapters.js';
import type { Clock } from '../../platform/time/index.js';
import { verifySignedWebhook } from '../webhook-signature.js';

export class FakeVideo implements VideoProvider {
  constructor(private readonly clock: Clock, private readonly secret = 'fake-video-secret') {}
  async directUpload(i: { mediaId: string }) { return { uploadUrl: `https://video.fake/${i.mediaId}`, ref: `vid_${i.mediaId}` }; }
  verifyWebhook(raw: Buffer, h: Headers) { return verifySignedWebhook(this.secret, raw, h, this.clock.now()); }
}

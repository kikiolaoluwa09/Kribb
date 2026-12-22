import type { ParsedEvent } from '../../../contracts/adapters.js';
import type { App } from '../../../platform/http/app.js';
import { registerWebhook } from '../../../platform/http/webhooks.js';
import type { Services } from '../services.js';

/** The provider's reference is all we take from either body. */
const refOf = (e: ParsedEvent): string => { const ref = (e.data as { ref?: unknown } | null)?.ref; return typeof ref === 'string' ? ref.slice(0, 200) : ''; };

export const registerAuthWebhooks = (app: App, { ctx, otp }: Services): void => {
  registerWebhook(app, ctx, {
    path: '/webhooks/sms', partner: 'sms', verify: (raw, h) => ctx.adapters.sms.verifyWebhook(raw, h), keep: (e) => ({ ref: refOf(e) }),
    handle: async (e, tx) => { if (e.type === 'sms.failed' && refOf(e)) await otp.deliveryFailed(tx, refOf(e)); },
  });
};

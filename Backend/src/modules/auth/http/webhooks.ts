import type { ParsedEvent } from '../../../contracts/adapters.js';
import type { App } from '../../../platform/http/app.js';
import { registerWebhook } from '../../../platform/http/webhooks.js';
import { newId } from '../../../platform/ids.js';
import type { Services } from '../services.js';

/** The provider's reference is all we take from either body. */
const refOf = (e: ParsedEvent): string => { const ref = (e.data as { ref?: unknown } | null)?.ref; return typeof ref === 'string' ? ref.slice(0, 200) : ''; };

export const registerAuthWebhooks = (app: App, { ctx, otp }: Services): void => {
  registerWebhook(app, ctx, {
    path: '/webhooks/sms', partner: 'sms', verify: (raw, h) => ctx.adapters.sms.verifyWebhook(raw, h), keep: (e) => ({ ref: refOf(e) }),
    handle: async (e, tx) => { if (e.type === 'sms.failed' && refOf(e)) await otp.deliveryFailed(tx, refOf(e)); },
  });
  registerWebhook(app, ctx, {
    path: '/webhooks/identity', partner: 'identity', verify: (raw, h) => ctx.adapters.identity.verifyWebhook(raw, h), keep: (e) => ({ ref: refOf(e) }),
    // Only a nudge. The worker asks the provider for the result, so late, repeated or reordered callbacks can't mislead it.
    handle: async (e, tx) => { if (refOf(e)) await ctx.emit(tx, { type: 'verification.callback_received', aggregate: 'verification', aggregateId: newId(), payload: { ref: refOf(e) } }); },
  });
};

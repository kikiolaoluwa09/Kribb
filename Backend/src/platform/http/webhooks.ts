import { z } from 'zod';
import type { ParsedEvent } from '../../contracts/adapters.js';
import type { Tx } from '../../contracts/index.js';
import { WebhookError } from '../../adapters/webhook-signature.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../db/index.js';
import { fail, invalidField } from '../errors/index.js';
import { newId } from '../ids.js';
import { sha256 } from '../crypto/index.js';
import type { App } from './app.js';

export interface WebhookOptions {
  path: `/webhooks/${string}`;
  /** Our name for the provider, never the company's. */
  partner: string;
  verify(raw: Buffer, headers: Headers): ParsedEvent;
  /** The only part of the event that is stored. Build it field by field: provider bodies hold personal data. */
  keep(event: ParsedEvent): Record<string, unknown>;
  /** Runs for repeats too, in the transaction that stores the event, so it must cope with seeing one twice. */
  handle(event: ParsedEvent, tx: Tx): Promise<void>;
}

/** A signed provider callback: checked over the raw bytes, stored once without personal data, then acted on. */
export const registerWebhook = (app: App, ctx: AppContext, o: WebhookOptions): void => {
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => { done(null, body); });
    scope.post(o.path, { config: { access: 'webhook' }, schema: { response: { 200: z.object({ received: z.literal(true) }) } } }, async (req) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v] as [string, string]] : [])));
      const now = ctx.clock.now();
      let event: ParsedEvent;
      try { event = o.verify(raw, headers); } catch (e) {
        const reason = e instanceof WebhookError ? e.reason : 'malformed';
        // G-17. The body may be a real person's data with a bad signature, so only its fingerprint is kept.
        await ctx.db.primary.insert(schema.rejectedWebhooks).values({ id: newId(), partner: o.partner, reason, rawBody: sha256(raw), headers: { body: 'sha256', bytes: raw.length }, receivedAt: now });
        ctx.logger.warn('webhook refused', { request_id: req.id, provider: o.partner, reason });
        throw reason === 'malformed' ? invalidField('body', 'unreadable') : fail('UNAUTHENTICATED');
      }
      await ctx.db.tx(async (tx) => {
        await q(tx).insert(schema.partnerEvents).values({ id: newId(), partner: o.partner, eventId: event.eventId, type: event.type, payload: o.keep(event), signatureOk: true, receivedAt: now }).onConflictDoNothing();
        await o.handle(event, tx);
      });
      return { received: true as const };
    });
  });
};

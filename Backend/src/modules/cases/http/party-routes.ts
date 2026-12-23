import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { idempotent, idempotentWithProvider, uuidParam } from '../../../platform/http/request.js';
import { RAISABLE } from '../intake.js';
import { EVIDENCE_BYTES, EVIDENCE_FILES, EVIDENCE_TYPES } from '../replies.js';
import type { Services } from '../services.js';
import { caseState, createViews, partyView, toState, userOf } from './views.js';

/** Every role reaches the policy, which is what says who is in the deal. */
const everyRole = { roles: ['renter', 'landlord', 'agent'] } as const;
const words = z.string().trim().min(1).max(4_000);
const evidenceBody = z.strictObject({
  note: words.optional(), files: z.array(z.strictObject({ media_id: z.uuid(), caption: z.string().trim().min(1).max(300).optional() })).max(EVIDENCE_FILES).default([]),
}).refine((b) => b.note !== undefined || b.files.length > 0, 'add a note or a file');

export const registerPartyRoutes = (app: App, s: Services): void => {
  const { ctx, store, intake, replies } = s;
  const views = createViews(s);
  app.post('/v1/deals/:id/cases', {
    config: { access: everyRole, idempotent: true },
    schema: { summary: 'Raise a case', description: 'For a paid deal whose money hasn’t been released. The money stays held from this moment until staff decide. The others have 2 working days to reply. A deal has one open case: a second gets CASE_OPEN with its ID.', params: uuidParam, body: z.strictObject({ kind: z.enum(RAISABLE), description: words }), response: { 201: caseState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toState(await intake.raise(tx, actor, req.params.id, req.body)) }));
  });
  app.get('/v1/cases/:id', {
    config: { access: everyRole, allowSuspended: true }, schema: { summary: 'A case I am part of', description: 'Links to evidence work for 5 minutes. Ask again for new ones.', params: uuidParam, response: { 200: partyView } },
  }, async (req, reply) => {
    const actor = userOf(req);
    const row = await store.get(req.params.id);
    await store.authorize(actor, 'case.view', row, { accountStatus: req.session!.accountStatus });
    reply.header('cache-control', 'no-store');
    return views.party(actor, row);
  });
  app.post('/v1/cases/:id/evidence/upload-url', {
    config: { access: everyRole, idempotent: true },
    schema: {
      summary: 'A link to send one file to', description: 'JPEG, PNG or PDF, up to 20 MB. Send it with PUT, then name it in evidence. Pass media_id for a new link to a file that expired or was refused.', params: uuidParam,
      body: z.strictObject({ content_type: z.enum(EVIDENCE_TYPES), size: z.int().positive().max(EVIDENCE_BYTES), media_id: z.uuid().optional() }), response: { 201: z.object({ media_id: z.uuid(), upload_url: z.string(), expires_at: z.iso.datetime() }) },
    },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotentWithProvider(ctx.idempotency, req, reply, async () => ({ status: 201, body: await replies.uploadUrl(actor, req.params.id, req.body) }));
  });
  app.post('/v1/cases/:id/evidence', {
    config: { access: everyRole, idempotent: true }, schema: { summary: 'Add evidence', description: 'A note, up to 10 files, or both. Everyone in the deal can see it. It also counts as my reply, and answers anything the case team has asked me for.', params: uuidParam, body: evidenceBody, response: { 201: caseState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toState(await replies.addEvidence(tx, actor, req.params.id, req.body)) }));
  });
  app.post('/v1/cases/:id/messages', {
    config: { access: everyRole, idempotent: true, rateLimit: 'messages' }, schema: { summary: 'Write in a case', description: 'Everyone in the deal and the case team can read it. Counts as my reply.', params: uuidParam, body: z.strictObject({ body: words }), response: { 201: caseState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toState(await replies.message(tx, actor, req.params.id, req.body.body)) }));
  });
  app.post('/v1/cases/:id/review-request', {
    config: { access: everyRole, idempotent: true }, schema: { summary: 'Ask someone else to look at the decision', description: 'Once each, within 7 days. The decision stands meanwhile. Whoever decided or approved it can’t handle the review.', params: uuidParam, body: z.strictObject({ reason: words }), response: { 200: caseState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 200, body: toState(await replies.requestReview(tx, actor, req.params.id, req.body.reason)) }));
  });
};

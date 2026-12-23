import type { FastifyRequest } from 'fastify';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { schema } from '../../../platform/db/index.js';
import { fail } from '../../../platform/errors/index.js';
import { pageOf, pageQuery, toPage } from '../../../platform/http/pagination.js';
import { actorOf, uuidParam } from '../../../platform/http/request.js';
import { ID_TYPES, LICENCE_DOCUMENT, REJECT_REASONS, REVIEWED } from '../checks.js';
import type { Services } from '../services.js';
import type { CheckRow } from '../verified.js';
import { everyRole, userOf, when } from './common.js';
import { checkKind, forOwner, ownCheck } from './views.js';

const agentOnly = { roles: ['agent'] } as const;
const reviewer = { staff: ['listing_reviewer'] } as const;
const DOCUMENT_SECONDS = 300;
const licenceNumber = z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9/ -]*$/);
const queueItem = z.object({
  id: z.uuid(), kind: checkKind, status: z.string(), subject_type: z.enum(['user', 'listing']), subject_id: z.uuid(), subject_name: z.string().nullable(), licence_number: z.string().nullable(), licence_expires_on: z.iso.date().nullable(),
  document_ready: z.boolean(), submitted_at: when,
}).meta({ id: 'ReviewItem' });

export const registerCheckRoutes = (app: App, s: Services): void => {
  const { ctx, checks, keyed } = s;

  app.post('/v1/verifications/identity', {
    config: { access: everyRole, idempotent: true },
    schema: {
      summary: 'Start an identity check', description: 'NIN or passport, plus a selfie, taken by the provider’s own screens. If provider_session_token is null the provider is down: the check waits as pending, and verification.ready_to_start says when to call this again.',
      body: z.strictObject({ id_type: z.enum(ID_TYPES) }), response: { 201: z.object({ check: ownCheck, provider_session_token: z.string().nullable() }) },
    },
  }, async (req, reply) => {
    const { id } = userOf(req);
    return keyed.withProvider(req, reply, { owner: id, secret: true }, async () => {
      const r = await checks.startIdentity(id, req.body.id_type);
      return { status: 201, body: { check: forOwner(r.check), provider_session_token: r.sessionToken } };
    });
  });
  app.get('/v1/verifications', { config: { access: everyRole }, schema: { summary: 'My checks, with dates', response: { 200: z.object({ data: z.array(ownCheck), verified_agent: z.boolean() }) } } }, async (req) => {
    const { id } = userOf(req);
    return { data: (await checks.own(id)).map(forOwner), verified_agent: await checks.port.isVerifiedAgent(id, ctx.clock.now()) };
  });
  app.post('/v1/verifications/lasrera/document-url', {
    config: { access: agentOnly, idempotent: true },
    schema: { summary: 'Get a link to upload the licence', body: z.strictObject({ content_type: z.string().max(60), size: z.int().positive(), media_id: z.uuid().optional() }), response: { 201: z.object({ media_id: z.uuid(), upload_url: z.string(), expires_at: when }) } },
  }, async (req, reply) => {
    const { id } = userOf(req);
    const { media_id, ...b } = req.body;
    return keyed.withProvider(req, reply, { owner: id, secret: true }, async () => ({ status: 201, body: await ctx.uploads.requestUrl({ owner: id, purpose: LICENCE_DOCUMENT, ...b, ...(media_id ? { media_id } : {}) }) }));
  });
  app.post('/v1/verifications/lasrera', {
    config: { access: agentOnly, idempotent: true },
    schema: {
      summary: 'Send a LASRERA licence for review', description: 'A person decides. Sending another replaces one still waiting; a licence already approved stays in force meanwhile.',
      body: z.strictObject({ licence_number: licenceNumber, licence_expires_on: z.iso.date(), document_media_id: z.uuid() }), response: { 201: ownCheck },
    },
  }, async (req, reply) => {
    const { id } = userOf(req);
    const b = req.body;
    return keyed.run(req, reply, { owner: id }, async (tx) => ({ status: 201, body: forOwner(await checks.submitLicence(tx, id, { licenceNumber: b.licence_number, expiresOn: b.licence_expires_on, mediaId: b.document_media_id })) }));
  });

  // ── Reviewers ───────────────────────────────────────────────
  const reviewerOf = async (req: FastifyRequest, id: string | null) => {
    const actor = actorOf(req);
    if (actor.type !== 'staff') throw fail('ROLE_NOT_ALLOWED');
    await ctx.authorize(actor, 'verification.review', { context: { accountStatus: 'active' }, entity: { type: 'verification', id }, ip: req.ip });
    return actor;
  };
  const items = async (rows: CheckRow[]) => {
    const ids = rows.filter((c) => c.subjectType === 'user').map((c) => c.subjectId);
    const names = ids.length === 0 ? [] : await ctx.db.primary.select({ id: schema.users.id, first: schema.users.firstName, last: schema.users.lastName }).from(schema.users).where(inArray(schema.users.id, ids));
    return (c: CheckRow): z.infer<typeof queueItem> => {
      const d = c.details as { licence_number?: string; licence_expires_on?: string };
      const who = names.find((n) => n.id === c.subjectId);
      return {
        id: c.id, kind: c.kind as z.infer<typeof checkKind>, status: c.status, subject_type: c.subjectType as 'user', subject_id: c.subjectId, subject_name: who ? `${who.first} ${who.last}` : null,
        licence_number: d.licence_number ?? null, licence_expires_on: d.licence_expires_on ?? null, document_ready: c.documentKey !== null, submitted_at: c.createdAt.toISOString(),
      };
    };
  };
  app.get('/v1/ops/verifications', {
    config: { access: reviewer },
    schema: { summary: 'Checks waiting for a person, oldest first', querystring: pageQuery(['created_at']).extend({ kind: z.enum(REVIEWED).optional(), status: z.enum(['pending', 'approved', 'failed', 'expired']).default('pending') }), response: { 200: pageOf(queueItem) } },
  }, async (req) => {
    await reviewerOf(req, null);
    const rows = await checks.queue(req.query);
    return toPage(rows, req.query.limit, 'created_at', (c) => [c.createdAt.toISOString(), c.id], await items(rows));
  });
  app.get('/v1/ops/verifications/:id', {
    config: { access: reviewer }, schema: { summary: 'One check, with a five-minute link to its document', params: uuidParam, response: { 200: queueItem.extend({ document_url: z.string().nullable() }) } },
  }, async (req) => {
    const row = await checks.forReview(req.params.id);
    await reviewerOf(req, row.id);
    return { ...(await items([row]))(row), document_url: row.documentKey ? await ctx.storage.presignGet({ bucket: 'private', key: row.documentKey, ttlSeconds: DOCUMENT_SECONDS }) : null };
  });
  app.post('/v1/ops/verifications/:id/approve', {
    config: { access: reviewer, idempotent: true },
    schema: { description: 'expires_on corrects the date the agent typed.', params: uuidParam, body: z.strictObject({ expires_on: z.iso.date().optional() }), response: { 200: queueItem } },
  }, async (req, reply) => {
    const staff = await reviewerOf(req, req.params.id);
    return keyed.run(req, reply, { owner: staff.id }, async (tx) => { const row = await checks.decide(tx, staff, req.params.id, { approve: true, expiresOn: req.body.expires_on }, req.ip); return { status: 200, body: (await items([row]))(row) }; });
  });
  app.post('/v1/ops/verifications/:id/reject', {
    config: { access: reviewer, idempotent: true },
    schema: { params: uuidParam, body: z.strictObject({ reason: z.enum(REJECT_REASONS) }), response: { 200: queueItem } },
  }, async (req, reply) => {
    const staff = await reviewerOf(req, req.params.id);
    return keyed.run(req, reply, { owner: staff.id }, async (tx) => { const row = await checks.decide(tx, staff, req.params.id, { approve: false, reason: req.body.reason }, req.ip); return { status: 200, body: (await items([row]))(row) }; });
  });
};

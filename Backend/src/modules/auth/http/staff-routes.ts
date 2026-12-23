import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../../../platform/http/app.js';
import { AppError, fail } from '../../../platform/errors/index.js';
import { actorOf, uuidParam } from '../../../platform/http/request.js';
import { STAFF_ROLES } from '../roles.js';
import type { Services } from '../services.js';
import { code, secretText, when } from './common.js';

const anyStaff = { staff: STAFF_ROLES } as const;
const adminOnly = { staff: ['admin'] } as const;
const signIn = { access: 'public', idempotent: true, rateLimit: 'auth_ip' } as const;
const session = z.object({ access_token: z.string(), access_expires_at: when, refresh_token: z.string(), session_expires_at: when.describe('Twelve hours after sign-in, whatever happens. Also ends after 30 idle minutes.') }).meta({ id: 'StaffSession' });
const email = z.email().max(200);
const resetBody = z.union([z.strictObject({ token: secretText, password: z.string().min(12).max(200), totp_code: code.optional() }), z.strictObject({ email })]);

export const registerStaffRoutes = (app: App, { staff, keyed }: Services): void => {
  const staffOf = (req: FastifyRequest) => { const a = actorOf(req); if (a.type !== 'staff') throw fail('ROLE_NOT_ALLOWED'); return a; };
  /** Every answer that could carry a token is sealed before it is stored. */
  const answer = (req: FastifyRequest, reply: FastifyReply, work: Parameters<typeof keyed.run>[3]) => keyed.run(req, reply, { secret: true }, work);

  app.post('/v1/ops/auth/login', {
    config: signIn,
    schema: {
      summary: 'Staff sign-in, step 1: email and password', description: 'The first time, or after an authenticator reset, enrolment holds the secret for the authenticator app. It is kept once step 2 succeeds.',
      body: z.strictObject({ email, password: z.string().min(1).max(200) }), response: { 200: z.object({ login_token: z.string(), expires_at: when, enrolment: z.object({ secret: z.string(), uri: z.string() }).nullable() }) },
    },
  }, async (req, reply) => answer(req, reply, async (tx) => {
    const r = await staff.login(tx, req.body.email, req.body.password);
    return r instanceof AppError ? r : { status: 200, body: r };
  }));
  app.post('/v1/ops/auth/totp', {
    config: signIn, schema: { summary: 'Staff sign-in, step 2: authenticator code', body: z.strictObject({ login_token: z.string().min(20).max(2_000), code }), response: { 200: session } },
  }, async (req, reply) => answer(req, reply, async (tx) => {
    const r = await staff.finish(tx, req.body.login_token, req.body.code, req.ip);
    return r instanceof AppError ? r : { status: 200, body: r };
  }));
  app.post('/v1/ops/auth/refresh', {
    config: signIn, schema: { description: 'Run one refresh at a time. Reusing an old token ends the session.', body: z.strictObject({ refresh_token: secretText }), response: { 200: session } },
  }, async (req, reply) => answer(req, reply, async (tx) => {
    const r = await staff.refresh(tx, req.body.refresh_token);
    return r instanceof AppError ? r : { status: 200, body: r };
  }));
  app.post('/v1/ops/auth/logout', {
    config: { access: anyStaff, idempotent: true, allowRevoked: true }, schema: { body: z.strictObject({}), response: { 200: z.object({ signed_out: z.literal(true) }) } },
  }, async (req, reply) => {
    const actor = staffOf(req);
    return keyed.run(req, reply, { owner: actor.id }, async (tx) => { await staff.logout(tx, actor); return { status: 200, body: { signed_out: true } }; });
  });
  app.post('/v1/ops/auth/password-reset', {
    config: signIn,
    schema: {
      summary: 'Ask for a reset link, or use one', description: 'With an email: always answers 202, and a link goes out if there is such an account. With the token from the link: sets the password, needs the authenticator code if one is enrolled, and ends every session.',
      body: resetBody, response: { 200: z.object({ status: z.literal('changed') }), 202: z.object({ status: z.literal('sent_if_known') }) },
    },
  }, async (req, reply) => keyed.run(req, reply, {}, async (tx) => {
    const b = req.body;
    if ('email' in b) { await staff.askReset(tx, b.email); return { status: 202, body: { status: 'sent_if_known' } }; }
    return (await staff.reset(tx, { token: b.token, password: b.password, totp: b.totp_code }, req.ip)) ?? { status: 200, body: { status: 'changed' } };
  }));
  app.post('/v1/ops/auth/totp-resets', {
    config: { access: adminOnly, idempotent: true },
    schema: { summary: 'Ask to reset a colleague’s lost authenticator', description: 'A second admin has 24 hours to approve it.', body: z.strictObject({ staff_id: z.uuid(), reason: z.string().trim().min(5).max(300) }), response: { 201: z.object({ id: z.uuid(), status: z.literal('pending') }) } },
  }, async (req, reply) => {
    const admin = staffOf(req);
    return keyed.run(req, reply, { owner: admin.id }, async (tx) => ({ status: 201, body: { id: await staff.askTotpReset(tx, admin, req.body.staff_id, req.body.reason, req.ip), status: 'pending' } }));
  });
  app.post('/v1/ops/auth/totp-resets/:id/approve', {
    config: { access: adminOnly, idempotent: true },
    schema: { summary: 'Second admin approves the reset', description: 'Clears the authenticator and password, ends every session and emails a new password link.', params: uuidParam, body: z.strictObject({}), response: { 200: z.object({ status: z.literal('approved') }) } },
  }, async (req, reply) => {
    const admin = staffOf(req);
    return keyed.run(req, reply, { owner: admin.id }, async (tx) => { await staff.approveTotpReset(tx, admin, req.params.id, req.ip); return { status: 200, body: { status: 'approved' } }; });
  });
};

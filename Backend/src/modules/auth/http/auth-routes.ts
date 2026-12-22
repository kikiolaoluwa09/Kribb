import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Role } from '../../../contracts/index.js';
import { AppError, fail, invalidField } from '../../../platform/errors/index.js';
import type { App } from '../../../platform/http/app.js';
import { q, schema } from '../../../platform/db/index.js';
import { newId } from '../../../platform/ids.js';
import { addMinutes } from '../../../platform/time/index.js';
import type { DeviceInfo } from '../sessions.js';
import type { Issued, OtpChannel } from '../otp.js';
import type { Services } from '../services.js';
import { channel, code, codeSent, device, everyRole, ipCountry, phone, role, secretText, signedIn, userOf, when } from './common.js';

const SIGN_UP_MINUTES = 30;
const signUp = z.object({ phone: z.string(), challenge: z.uuid(), exp: z.int(), device: z.custom<DeviceInfo>() });
const name = z.string().trim().min(1).max(60).regex(/^[\p{L}\p{M}][\p{L}\p{M}'’. -]*$/u, 'letters only');
export const names = { first_name: name, last_name: name };

const otpBody = z.strictObject({ phone, channel: channel.default('sms'), device_id: z.uuid() });
const verifyBody = z.strictObject({ challenge_id: z.uuid(), code, device });
const verified = z.discriminatedUnion('status', [
  z.object({ status: z.literal('signed_in'), session: signedIn }),
  z.object({ status: z.literal('needs_profile'), sign_up_token: z.string(), expires_at: when }),
]);
const stepUpBody = z.union([z.strictObject({ challenge_id: z.uuid(), code }), z.strictObject({ channel: channel.optional() })]);
const stepUpAnswer = z.discriminatedUnion('status', [
  z.object({ status: z.literal('code_sent'), ...codeSent }),
  z.object({ status: z.literal('confirmed'), step_up_token: z.string(), expires_at: when }),
]);
const createBody = z.strictObject({ ...names, role, terms_version: z.string().max(40), privacy_version: z.string().max(40) });
export const sentView = (i: Issued) => ({ challenge_id: i.challengeId, resend_at: i.resendAt.toISOString(), voice_available: i.voiceAvailable });

export const registerAuthRoutes = (app: App, s: Services): void => {
  const { ctx, otp, sessions, accounts, keyed, tokens } = s;
  const bearerOf = (req: FastifyRequest) => (req.headers.authorization ?? '').replace(/^Bearer /, '');

  app.post('/v1/auth/otp', {
    config: { access: 'public', idempotent: true, rateLimit: 'otp_ip' },
    schema: { summary: 'Send a sign-in code', description: 'Answers the same way whether or not the number has an account.', body: otpBody, response: { 200: z.object(codeSent) } },
  }, async (req, reply) => {
    await ctx.rateLimit('otp_device', { actor: req.body.device_id });
    return keyed.withProvider(req, reply, {}, async () => ({ status: 200, body: sentView(await otp.issue({ phone: req.body.phone, channel: req.body.channel, purpose: 'sign_in', deviceId: req.body.device_id })) }));
  });

  app.post('/v1/auth/otp/verify', {
    config: { access: 'public', idempotent: true, rateLimit: 'auth_ip' },
    schema: { summary: 'Sign in with the code', description: 'A number without an account gets a sign-up token for POST /v1/me instead.', body: verifyBody, response: { 200: verified } },
  }, async (req, reply) => keyed.run(req, reply, { secret: true }, async (tx) => {
    const challenge = await otp.attempt(tx, { challengeId: req.body.challenge_id, code: req.body.code, purpose: 'sign_in' });
    if (challenge instanceof AppError) return challenge;
    const user = await accounts.byHash(challenge.phoneHash, tx);
    if (!user) {
      const expiresAt = addMinutes(ctx.clock.now(), SIGN_UP_MINUTES);
      const claims = { phone: await ctx.crypto.decryptPhone(challenge.phoneEnc!), challenge: challenge.id, exp: expiresAt.getTime(), device: req.body.device };
      return { status: 200, body: { status: 'needs_profile', sign_up_token: (await ctx.crypto.encrypt(JSON.stringify(claims), 'sign-up')).toString('base64url'), expires_at: expiresAt.toISOString() } };
    }
    // The code is right, so the caller holds the number and may be told. A suspended person can still see open deals (4.4).
    if (user.status !== 'active' && user.status !== 'suspended') return fail('ACCOUNT_SUSPENDED');
    await otp.belongsTo(tx, challenge.id, user.id);
    await accounts.phoneChecked(tx, user.id);
    const { sessionId: _, ...session } = await sessions.open(tx, { userId: user.id, roles: user.roles as Role[], device: req.body.device, ipCountry: ipCountry(req), challengeId: challenge.id });
    return { status: 200, body: { status: 'signed_in', session } };
  }));

  app.post('/v1/me', {
    config: { access: 'sign_up_token', idempotent: true, rateLimit: 'auth_ip' },
    schema: { summary: 'Create the account', description: 'Send the sign-up token as the bearer token.', body: createBody, response: { 201: signedIn } },
  }, async (req, reply) => {
    const opened = await ctx.crypto.decrypt(Buffer.from(bearerOf(req), 'base64url'), 'sign-up').then((t) => signUp.safeParse(JSON.parse(t)), () => null);
    if (!opened?.success || opened.data.exp <= ctx.clock.now().getTime()) throw fail('UNAUTHENTICATED');
    const { phone: number, challenge, device: from } = opened.data;
    return keyed.run(req, reply, { owner: challenge, secret: true }, async (tx) => {
      await checkLegal(req.body);
      const now = ctx.clock.now();
      const { enc, hash } = await ctx.crypto.encryptPhone(number);
      const id = newId();
      const b = req.body;
      const made = await q(tx).insert(schema.users).values({ id, phoneEnc: enc, phoneHash: hash, firstName: b.first_name, lastName: b.last_name, roles: [b.role], termsVersion: b.terms_version, privacyVersion: b.privacy_version, createdAt: now })
        .onConflictDoNothing({ target: schema.users.phoneHash }).returning({ id: schema.users.id });
      if (made.length === 0) throw fail('STATE_CHANGED'); // signed up meanwhile, with this same proven number
      if (b.role === 'agent') await q(tx).insert(schema.agentProfiles).values({ userId: id });
      await otp.belongsTo(tx, challenge, id);
      await accounts.phoneChecked(tx, id);
      const { sessionId, ...session } = await sessions.open(tx, { userId: id, roles: [b.role], device: from, ipCountry: ipCountry(req), challengeId: challenge, firstEver: true });
      await ctx.emit(tx, { type: 'user.role_added', aggregate: 'user', aggregateId: id, payload: { user_id: id, role: b.role } });
      await ctx.audit(tx, { actor: { type: 'user', id, role: b.role, sessionId }, action: 'user.created', entity: { type: 'user', id }, after: { roles: [b.role], terms_version: b.terms_version, privacy_version: b.privacy_version }, ip: req.ip });
      return { status: 201, body: session };
    });
  });
  const checkLegal = async (b: { terms_version: string; privacy_version: string }) => {
    const now = await ctx.config.getConfig('app.legal_versions', ctx.clock.now());
    if (b.terms_version !== now.terms) throw invalidField('terms_version', 'not_current');
    if (b.privacy_version !== now.privacy) throw invalidField('privacy_version', 'not_current');
  };

  app.post('/v1/auth/refresh', {
    config: { access: 'public', idempotent: true, rateLimit: 'auth_ip' },
    schema: {
      summary: 'Swap a refresh token for new tokens',
      description: 'Run ONE refresh at a time. Each refresh token works once: sending an old one again under a different Idempotency-Key looks like theft, so the session is ended and its owner is warned. If the answer is lost, repeat the call with the same Idempotency-Key and the same token to receive it again.',
      body: z.strictObject({ refresh_token: secretText }), response: { 200: signedIn },
    },
  }, async (req, reply) => keyed.run(req, reply, { secret: true }, async (tx) => {
    const r = await sessions.refresh(tx, req.body.refresh_token, ipCountry(req));
    return r instanceof AppError ? r : { status: 200, body: r };
  }));

  app.post('/v1/auth/switch-role', {
    config: { access: everyRole, idempotent: true, allowSuspended: true },
    schema: { summary: 'Change mode', description: 'The session and refresh token stay the same. Access tokens for the old mode stop working at once.', body: z.strictObject({ role }), response: { 200: signedIn.omit({ refresh_token: true, refresh_expires_at: true }) } },
  }, async (req, reply) => {
    const user = userOf(req);
    return keyed.run(req, reply, { owner: user.id, secret: true }, async (tx) => ({ status: 200, body: await sessions.switchRole(tx, user.id, user.sessionId, req.body.role) }));
  });

  app.post('/v1/auth/logout', {
    config: { access: everyRole, idempotent: true, allowSuspended: true, allowRevoked: true },
    schema: { summary: 'Sign out', body: z.strictObject({ all_devices: z.boolean().default(false) }), response: { 200: z.object({ signed_out: z.literal(true) }) } },
  }, async (req, reply) => {
    const user = userOf(req);
    return keyed.run(req, reply, { owner: user.id }, async (tx) => {
      // An ended session may only hear its answer again. It can't be used to end the others.
      if (req.body.all_devices && (await ctx.ports.sessions.verify(bearerOf(req)))) await sessions.revokeAll(user.id, tx);
      else await sessions.revoke(tx, user.sessionId);
      return { status: 200, body: { signed_out: true } };
    });
  });

  app.post('/v1/auth/not-me', {
    config: { access: 'public', idempotent: true, rateLimit: 'auth_ip' },
    schema: {
      summary: '“This wasn’t me”',
      description: 'Locks sign-in, ends every session and asks for a security case. Send the challenge ID from the new-device notice, or the ID in the message link together with its code. The answer never says whether anything was found.',
      body: z.strictObject({ challenge_id: z.uuid(), code: code.optional() }), response: { 202: z.object({ received: z.literal(true) }) },
    },
  }, async (req, reply) => keyed.run(req, reply, {}, async (tx) => {
    const challenge = await otp.get(tx, req.body.challenge_id);
    if (challenge) {
      // An unused number-change code went to the NEW number, perhaps mistyped. Its holder has no say over the account.
      const proof = req.body.code && !challenge.usedAt && challenge.purpose !== 'number_change'
        ? await otp.attempt(tx, { challengeId: challenge.id, code: req.body.code }).catch((e: unknown) => { if (e instanceof AppError) return e; throw e; })
        : null;
      await accounts.reportNotMe(tx, challenge, proof !== null && !(proof instanceof AppError));
    }
    return { status: 202, body: { received: true } };
  }));

  app.post('/v1/auth/step-up', {
    config: { access: everyRole, idempotent: true, rateLimit: 'auth_ip' },
    schema: {
      summary: 'Confirm it is you',
      description: 'First call it with an optional channel: a code goes to your number. Then call it with the challenge ID and code for a token that lasts 5 minutes. Send that as X-Step-Up-Token.',
      body: stepUpBody, response: { 200: stepUpAnswer },
    },
  }, async (req, reply) => {
    const user = userOf(req);
    const b = req.body;
    if ('challenge_id' in b) {
      return keyed.run(req, reply, { owner: user.id, secret: true }, async (tx) => {
        const challenge = await otp.attempt(tx, { challengeId: b.challenge_id, code: b.code, purpose: 'step_up', userId: user.id });
        if (challenge instanceof AppError) return challenge;
        const { token, expiresAt } = tokens.issue('step_up', { sub: user.id, sid: user.sessionId, role: user.role });
        return { status: 200, body: { status: 'confirmed', step_up_token: token, expires_at: expiresAt.toISOString() } };
      });
    }
    return keyed.withProvider(req, reply, { owner: user.id, secret: true }, async () => {
      const own = await ctx.crypto.decryptPhone((await accounts.must(user.id)).phoneEnc);
      return { status: 200, body: { status: 'code_sent', ...sentView(await otp.issue({ phone: own, channel: (b.channel ?? 'sms') satisfies OtpChannel, purpose: 'step_up', userId: user.id })) } };
    });
  });
};

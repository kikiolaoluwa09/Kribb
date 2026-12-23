import { randomUUID } from 'node:crypto';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest, type RawServerDefault } from 'fastify';
import type { FastifyBaseLogger, RawReplyDefaultExpression, RawRequestDefaultExpression } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors, jsonSchemaTransform, jsonSchemaTransformObject, serializerCompiler, validatorCompiler, type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ProviderError } from '../../adapters/guard.js';
import type { AppContext } from '../../context.js';
import { AppError, ERROR_CODES, errorBody, fail } from '../errors/index.js';
import { errorFields, pseudonym } from '../logger/index.js';
import { idempotencyKey } from './request.js';
import type { Access, RouteConfig } from './types.js';

export type App = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, FastifyBaseLogger, ZodTypeProvider>;

export const errorSchema = z.object({
  error: z.object({ code: z.enum(ERROR_CODES as [string, ...string[]]), message: z.string(), details: z.record(z.string(), z.unknown()), request_id: z.string() }),
}).meta({ id: 'Error' });

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const isStrict = (s: unknown): boolean =>
  s instanceof z.ZodUnion ? s.def.options.every(isStrict) : s instanceof z.ZodObject && s.def.catchall instanceof z.ZodNever;

/** Conventions that would otherwise depend on someone noticing in review. */
const checkRoute = (route: { url: string; method: string | string[]; schema?: { body?: unknown; params?: unknown } | undefined; config?: Partial<RouteConfig> | undefined }): void => {
  const where = `${String(route.method)} ${route.url}`;
  const { access, idempotent } = route.config ?? {};
  if (!access) throw new Error(`${where}: say who may call it with config.access`);
  const staffSignIn = access === 'public' && STAFF_SIGN_IN.test(route.url);
  if (!staffSignIn && route.url.startsWith('/v1/ops/') !== (typeof access === 'object' && 'staff' in access)) throw new Error(`${where}: /v1/ops/* is for staff, and staff routes live there`);
  if (route.url.startsWith('/webhooks/') !== (access === 'webhook')) throw new Error(`${where}: webhooks live under /webhooks/`);
  if (access === 'sign_up_token' && !(route.url === '/v1/me' && route.method === 'POST')) throw new Error(`${where}: only creating a profile takes a sign-up token`);
  if (access === 'public' && !staffSignIn && !PUBLIC.some((p) => p.test(route.url))) throw new Error(`${where}: not on the list of routes that need no session (R20)`);
  const methods = [route.method].flat();
  if (methods.includes('POST') && access !== 'webhook' && idempotent === undefined) throw new Error(`${where}: set config.idempotent`);
  if (route.url.includes(':') && !route.schema?.params) throw new Error(`${where}: path parameters need a schema`);
  if (methods.some((m) => WRITES.has(m)) && access !== 'webhook' && route.schema?.body !== undefined && !isStrict(route.schema.body)) {
    throw new Error(`${where}: write bodies must be z.strictObject so unknown fields are rejected`);
  }
};
const STAFF_SIGN_IN = /^\/v1\/ops\/auth\/(login|totp|refresh|password-reset)$/;
const PUBLIC = [/^\/v1\/auth\//, /^\/v1\/(health|config|openapi\.json)$/, /^\/v1\/public\/listings\/:slug$/];
/** Still answer during maintenance: the app needs these to explain it, staff to end it, and partners must not lose events. */
const SURVIVES_MAINTENANCE = [/^\/v1\/(health|config|openapi\.json)$/, /^\/v1\/ops\//, /^\/webhooks\//];

const olderThan = (version: string, minimum: string): boolean => {
  const [a, b] = [version, minimum].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((a![i] ?? 0) !== (b![i] ?? 0)) return (a![i] ?? 0) < (b![i] ?? 0);
  return false;
};

export const toAppError = (e: unknown): AppError => {
  if (e instanceof AppError) return e;
  if (hasZodFastifySchemaValidationErrors(e)) {
    const fields = Object.fromEntries(e.validation.map((v) => [v.instancePath.split('/').filter(Boolean).join('.') || (e.validationContext ?? 'request'), v.message ?? 'invalid']));
    return fail('VALIDATION_FAILED', { fields }, e);
  }
  if (e instanceof z.ZodError) return fail('VALIDATION_FAILED', { fields: Object.fromEntries(e.issues.map((i) => [i.path.join('.'), i.message])) }, e);
  if (e instanceof ProviderError) return fail(e.provider === 'payment' && e.kind !== 'rejected' ? 'PARTNER_UNAVAILABLE' : 'PROVIDER_ERROR', {}, e);
  const status = (e as Partial<FastifyError>)?.statusCode;
  // Malformed JSON, wrong content type, oversized body.
  if (typeof status === 'number' && status >= 400 && status < 500) return fail('VALIDATION_FAILED', { fields: { body: 'unreadable' } }, e);
  return fail('INTERNAL', {}, e);
};

export const createHttpApp = async (ctx: AppContext): Promise<App> => {
  const app = Fastify({
    logger: false, // our own allow-listed logger writes the request line
    genReqId: () => randomUUID(),
    trustProxy: (_address, hop) => hop === 0, // one load balancer in front; anything further left in X-Forwarded-For is the client's claim
    bodyLimit: 1_048_576,
    routerOptions: { maxParamLength: 200 },
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('session', null);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Kribb API', version: '1.0.0' },
      components: { securitySchemes: { session: { type: 'http', scheme: 'bearer' } } },
    },
    transform: (input) => {
      const access = (input.route.config)?.access;
      const done = jsonSchemaTransform(input);
      if (input.route.config?.idempotent) {
        const headers = (done.schema.headers ?? { type: 'object', properties: {} }) as { properties: object; required?: string[] };
        done.schema.headers = { ...headers, properties: { ...headers.properties, 'Idempotency-Key': { type: 'string', format: 'uuid' } }, required: [...(headers.required ?? []), 'Idempotency-Key'] };
      }
      return typeof access === 'object' || access === 'sign_up_token' ? { ...done, schema: { ...done.schema, security: [{ session: [] }] } } : done;
    },
    transformObject: jsonSchemaTransformObject,
  });

  app.addHook('onRoute', (route) => {
    if (route.method === 'HEAD' || route.method === 'OPTIONS') return;
    checkRoute(route);
    // Every endpoint documents the same error body.
    const schema = (route.schema ??= {});
    schema.response = { ...(schema.response as object | undefined), '4xx': errorSchema, '5xx': errorSchema };
  });

  app.addHook('onRequest', async (req, reply) => { reply.header('X-Request-Id', req.id); });
  app.addHook('onRequest', async (req) => {
    const config = req.routeOptions.config;
    const url = req.routeOptions.url;
    if (!config.access || !url) return; // unknown route: the not-found handler answers
    const access: Access = config.access;

    if (!SURVIVES_MAINTENANCE.some((r) => r.test(url))) {
      const system = await ctx.systemState();
      if (system.status === 'maintenance' || (system.status === 'read_only' && WRITES.has(req.method))) {
        throw fail('MAINTENANCE', { until: system.until?.toISOString() ?? null });
      }
    }
    if (access !== 'webhook' && !SURVIVES_MAINTENANCE[0]!.test(url)) {
      const version = req.headers['x-app-version'];
      const minimum = await ctx.config.getConfig('app.min_version', ctx.clock.now());
      if (typeof version === 'string' && /^\d+(\.\d+){0,2}$/.test(version) && olderThan(version, minimum)) throw fail('UPGRADE_REQUIRED', { min_app_version: minimum });
    }
    const deal = (req.params as { id?: string } | undefined)?.id;
    if (access === 'public' || access === 'webhook') {
      if (config.rateLimit) await ctx.rateLimit(config.rateLimit, { ip: req.ip, ...(deal ? { deal } : {}) });
      return;
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (access === 'sign_up_token') {
      if (!token) throw fail('UNAUTHENTICATED'); // the handler opens and checks it
      if (config.rateLimit) await ctx.rateLimit(config.rateLimit, { ip: req.ip });
      return;
    }
    const session = token ? await ctx.ports.sessions.verify(token, config.allowRevoked ? { allowRevoked: true } : {}) : null;
    if (!session) throw fail('UNAUTHENTICATED');
    req.session = session;
    const { actor } = session;
    const allowed = 'staff' in access ? actor.type === 'staff' && actor.roles.some((r) => access.staff.includes(r)) : actor.type === 'user' && access.roles.includes(actor.role);
    if (!allowed) throw fail('ROLE_NOT_ALLOWED');
    if (session.accountStatus !== 'active' && !(session.accountStatus === 'suspended' && config.allowSuspended)) throw fail('ACCOUNT_SUSPENDED');
    await ctx.rateLimit(actor.type === 'staff' ? 'console' : 'general', { actor: actor.id });
    if (config.rateLimit) await ctx.rateLimit(config.rateLimit, { actor: actor.id, ip: req.ip, ...(deal ? { deal } : {}) });
    if (config.idempotent) idempotencyKey(req); // missing key fails before any work
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unknown';
    const seconds = reply.elapsedTime / 1000;
    if (!route.endsWith('/stream')) ctx.telemetry.httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, seconds);
    ctx.logger.info('request', { request_id: req.id, method: req.method, route, status: reply.statusCode, duration_ms: Math.round(reply.elapsedTime), ...who(ctx, req) });
  });

  app.setErrorHandler((error, req, reply) => {
    const e = toAppError(error);
    if (e.httpStatus >= 500) {
      ctx.logger.error('request failed', { request_id: req.id, route: req.routeOptions.url ?? null, code: e.code, ...errorFields(e.cause ?? e) });
      if (e.code === 'INTERNAL') ctx.telemetry.captureError(e.cause ?? e, { request_id: req.id });
    }
    return reply.status(e.httpStatus).send(errorBody(e, req.id));
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send(errorBody(fail('NOT_FOUND'), req.id)));
  return app;
};

const who = (ctx: AppContext, req: FastifyRequest) => {
  const a = req.session?.actor;
  return a ? { user: pseudonym(ctx.crypto, a.id), actor_type: a.type, role: a.type === 'user' ? a.role : null } : {};
};

import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ROLES } from '../roles.js';
import { schema, q } from '../../../platform/db/index.js';
import { eq } from 'drizzle-orm';
import { maskPhone } from '../../../platform/crypto/index.js';
import { AppError, invalidField } from '../../../platform/errors/index.js';
import type { App } from '../../../platform/http/app.js';
import { requireStepUp, uuidParam } from '../../../platform/http/request.js';
import { moneyIn, toWire, wireMoney } from '../../../platform/money/index.js';
import { redact } from '../../../platform/audit/index.js';
import { lagosDate } from '../../../platform/time/index.js';
import { PHOTO } from '../profiles.js';
import type { Services } from '../services.js';
import { names, sentView } from './auth-routes.js';
import { channel, code, codeSent, everyRole, phone, platform, role, userOf, when } from './common.js';
import { forPublic, publicCheck } from './views.js';

const agentOnly = { roles: ['agent'] } as const;
const renterOnly = { roles: ['renter'] } as const;
const meView = z.object({
  id: z.uuid(), first_name: z.string(), last_name: z.string(), phone_masked: z.string(), email: z.string().nullable(), roles: z.array(role), active_role: role, status: z.string(),
  show_first_name: z.boolean(), share_usage_data: z.boolean(), terms: z.object({ terms_version: z.string(), privacy_version: z.string(), current: z.boolean() }),
  verified_agent: z.boolean().describe('In-date identity and LASRERA checks, worked out now'), created_at: when,
}).meta({ id: 'Me' });
const deviceView = z.object({ id: z.uuid(), platform: z.string(), app_version: z.string().nullable(), push_enabled: z.boolean(), last_seen_at: when.nullable(), created_at: when });
const area = z.object({ id: z.uuid(), name: z.string(), lga: z.string() });
const areaIds = (max: number) => z.array(z.uuid()).min(1).max(max);
const rent = moneyIn.nullable().default(null);
const preferencesBody = z.strictObject({
  area_ids: areaIds(10), budget_min: rent, budget_max: rent, bedrooms: z.array(z.int().min(0).max(10)).max(11).default([]), move_in_from: z.iso.date().nullable().default(null), share_with_agents: z.boolean().default(true),
}).refine((b) => b.budget_min === null || b.budget_max === null || b.budget_min <= b.budget_max, { path: ['budget_max'], message: 'must not be below budget_min' });
const preferencesView = z.object({ areas: z.array(area), budget_min: wireMoney.nullable(), budget_max: wireMoney.nullable(), bedrooms: z.array(z.int()), move_in_from: z.iso.date().nullable(), share_with_agents: z.boolean() });
const agentView = z.object({ about: z.string().nullable(), photo_url: z.string().nullable(), years_letting: z.int().nullable(), show_agency: z.boolean(), agency: z.object({ id: z.uuid(), name: z.string() }).nullable(), areas: z.array(area) });
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
const hoursView = z.object({ gap_minutes: z.int(), hours: z.array(z.object({ weekday: z.int().describe('0 is Sunday'), opens: clock, closes: clock })) });
const hoursBody = z.strictObject({
  gap_minutes: z.int().min(0).max(240), hours: z.array(z.strictObject({ weekday: z.int().min(0).max(6), opens: clock, closes: clock }).refine((h) => h.opens < h.closes, { path: ['closes'], message: 'must be after opens' })).max(7),
}).refine((b) => new Set(b.hours.map((h) => h.weekday)).size === b.hours.length, { path: ['hours'], message: 'one entry per weekday' });
const rating = z.object({ average: z.number().nullable(), count: z.int(), breakdown: z.record(z.string(), z.int()) });
const agentPage = z.object({
  id: z.uuid(), first_name: z.string(), last_name: z.string(), about: z.string().nullable(), photo_url: z.string().nullable(), years_letting: z.int().nullable(), agency_name: z.string().nullable(), areas: z.array(area),
  verified_agent: z.boolean(), checks: z.array(publicCheck), homes: z.array(z.object({ id: z.uuid(), title: z.string(), area_name: z.string() })), rating,
});
const numberBody = z.union([z.strictObject({ phone, channel: channel.default('sms') }), z.strictObject({ challenge_id: z.uuid(), code })]);
const numberAnswer = z.discriminatedUnion('status', [
  z.object({ status: z.literal('code_sent'), ...codeSent }),
  z.object({ status: z.literal('selfie_pending'), provider_session_token: z.string() }),
  z.object({ status: z.literal('manual_review') }),
]);
/** Contact details in free text would get round R10. */
const about = z.string().trim().max(300).refine((t) => redact(t) === t && !/@\w+\.|https?:|www\./i.test(t), 'no phone numbers, emails or links');

export const registerMeRoutes = (app: App, s: Services): void => {
  const { ctx, accounts, sessions, profiles, keyed, numberChange } = s;
  const freshStepUp = requireStepUp(ctx.ports.sessions);
  const me = async (req: FastifyRequest) => {
    const actor = userOf(req);
    const { user: u, verified, termsCurrent } = await profiles.me(actor.id);
    return {
      id: u.id, first_name: u.firstName, last_name: u.lastName, phone_masked: maskPhone(await ctx.crypto.decryptPhone(u.phoneEnc)), email: u.email, roles: u.roles as (typeof ROLES)[number][], active_role: actor.role, status: u.status,
      show_first_name: u.showFirstName, share_usage_data: u.shareUsageData, terms: { terms_version: u.termsVersion, privacy_version: u.privacyVersion, current: termsCurrent }, verified_agent: verified, created_at: u.createdAt.toISOString(),
    };
  };

  app.get('/v1/me', { config: { access: everyRole, allowSuspended: true }, schema: { response: { 200: meView } } }, me);
  app.patch('/v1/me', {
    config: { access: everyRole },
    schema: {
      description: 'Names are fixed while an identity check is in force, because the check vouches for them.',
      body: z.strictObject({ ...names, email: z.email().max(200).nullable(), show_first_name: z.boolean(), share_usage_data: z.boolean() }).partial(), response: { 200: meView },
    },
  }, async (req) => {
    const b = req.body;
    await profiles.update(userOf(req).id, {
      ...(b.first_name !== undefined ? { firstName: b.first_name } : {}), ...(b.last_name !== undefined ? { lastName: b.last_name } : {}), ...(b.email !== undefined ? { email: b.email } : {}),
      ...(b.show_first_name !== undefined ? { showFirstName: b.show_first_name } : {}), ...(b.share_usage_data !== undefined ? { shareUsageData: b.share_usage_data } : {}),
    });
    return me(req);
  });
  app.post('/v1/me/roles', {
    config: { access: everyRole, idempotent: true },
    schema: { description: 'A landlord can draft listings at once. An agent needs approved identity and LASRERA checks before applying for mandates.', body: z.strictObject({ role }), response: { 200: z.object({ roles: z.array(role) }) } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return keyed.run(req, reply, { owner: actor.id }, async (tx) => {
      await profiles.addRole(tx, actor, req.body.role, req.ip);
      return { status: 200, body: { roles: (await accounts.must(actor.id, tx)).roles } };
    });
  });
  app.post('/v1/me/terms-acceptance', {
    config: { access: everyRole, idempotent: true },
    schema: { body: z.strictObject({ terms_version: z.string().max(40), privacy_version: z.string().max(40) }), response: { 200: z.object({ terms_version: z.string(), privacy_version: z.string(), current: z.literal(true) }) } },
  }, async (req, reply) => {
    const actor = userOf(req);
    const b = req.body;
    return keyed.run(req, reply, { owner: actor.id }, async (tx) => {
      const legal = await ctx.config.getConfig('app.legal_versions', ctx.clock.now());
      if (b.terms_version !== legal.terms) throw invalidField('terms_version', 'not_current');
      if (b.privacy_version !== legal.privacy) throw invalidField('privacy_version', 'not_current');
      await q(tx).update(schema.users).set({ termsVersion: legal.terms, privacyVersion: legal.privacy }).where(eq(schema.users.id, actor.id));
      await ctx.audit(tx, { actor, action: 'user.terms_accepted', entity: { type: 'user', id: actor.id }, after: { ...b }, ip: req.ip });
      return { status: 200, body: { ...b, current: true } };
    });
  });

  const showDevice = (d: Awaited<ReturnType<typeof profiles.devices>>[number]) => ({ id: d.id, platform: d.platform, app_version: d.appVersion, push_enabled: d.pushToken !== null, last_seen_at: d.lastSeenAt?.toISOString() ?? null, created_at: d.createdAt.toISOString() });
  app.get('/v1/me/devices', { config: { access: everyRole }, schema: { response: { 200: z.object({ data: z.array(deviceView) }) } } }, async (req) => ({ data: (await profiles.devices(userOf(req).id)).map(showDevice) }));
  app.post('/v1/me/devices', {
    config: { access: everyRole, idempotent: true },
    schema: { summary: 'Register or refresh the push token', body: z.strictObject({ id: z.uuid().describe('The installation ID used at sign-in'), platform, app_version: z.string().max(20).optional(), push_token: z.string().min(1).max(400).nullable() }), response: { 200: deviceView } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return keyed.run(req, reply, { owner: actor.id }, async (tx) => {
      const { id } = await sessions.saveDevice(tx, actor.id, req.body);
      const [row] = await q(tx).select().from(schema.devices).where(eq(schema.devices.id, id));
      return { status: 200, body: showDevice(row!) };
    });
  });
  app.delete('/v1/me/devices/:id', { config: { access: everyRole }, schema: { summary: 'Forget a device and sign it out', params: uuidParam, response: { 204: z.null() } } }, async (req, reply) => {
    await profiles.removeDevice(userOf(req).id, req.params.id);
    return reply.status(204).send(null);
  });

  const preferences = async (id: string) => {
    const p = await profiles.preferences(id);
    return {
      areas: p?.areas ?? [], budget_min: p?.budgetMin == null ? null : toWire(p.budgetMin), budget_max: p?.budgetMax == null ? null : toWire(p.budgetMax), bedrooms: p?.bedrooms ?? [],
      move_in_from: p?.moveInFrom ?? null, share_with_agents: p?.shareWithAgents ?? true,
    };
  };
  app.get('/v1/me/renter-preferences', { config: { access: renterOnly }, schema: { response: { 200: preferencesView } } }, async (req) => preferences(userOf(req).id));
  app.put('/v1/me/renter-preferences', { config: { access: renterOnly }, schema: { body: preferencesBody, response: { 200: preferencesView } } }, async (req) => {
    const b = req.body;
    if (b.move_in_from && b.move_in_from < lagosDate(ctx.clock.now())) throw invalidField('move_in_from', 'in_the_past');
    await profiles.savePreferences(userOf(req).id, { areas: b.area_ids, budgetMin: b.budget_min, budgetMax: b.budget_max, bedrooms: [...new Set(b.bedrooms)].sort((x, y) => x - y), moveInFrom: b.move_in_from, shareWithAgents: b.share_with_agents });
    return preferences(userOf(req).id);
  });

  const agent = async (id: string) => { const a = await profiles.agent(id); return { about: a.about, photo_url: a.photoUrl, years_letting: a.yearsLetting, show_agency: a.showAgency, agency: a.agency, areas: a.areas }; };
  app.get('/v1/me/agent-profile', { config: { access: agentOnly }, schema: { response: { 200: agentView } } }, async (req) => agent(userOf(req).id));
  app.patch('/v1/me/agent-profile', {
    config: { access: agentOnly },
    schema: {
      description: 'Send photo_media_id once the photo has been uploaded. It appears after it has been scanned; media.ready says when.',
      body: z.strictObject({ about: about.nullable(), photo_media_id: z.uuid().nullable(), show_agency: z.boolean(), years_letting: z.int().min(0).max(70).nullable() }).partial(), response: { 200: agentView },
    },
  }, async (req) => {
    const b = req.body;
    await profiles.updateAgent(userOf(req).id, {
      ...(b.about !== undefined ? { about: b.about || null } : {}), ...(b.show_agency !== undefined ? { showAgency: b.show_agency } : {}), ...(b.years_letting !== undefined ? { yearsLetting: b.years_letting } : {}),
    }, b.photo_media_id);
    return agent(userOf(req).id);
  });
  app.post('/v1/me/agent-profile/photo-url', {
    config: { access: agentOnly, idempotent: true },
    schema: { summary: 'Get a link to upload a photo', body: z.strictObject({ content_type: z.string().max(60), size: z.int().positive(), media_id: z.uuid().optional() }), response: { 201: z.object({ media_id: z.uuid(), upload_url: z.string(), expires_at: when }) } },
  }, async (req, reply) => {
    const { id } = userOf(req);
    const { media_id, ...b } = req.body;
    return keyed.withProvider(req, reply, { owner: id, secret: true }, async () => ({ status: 201, body: await ctx.uploads.requestUrl({ owner: id, purpose: PHOTO, ...b, ...(media_id ? { media_id } : {}) }) }));
  });
  app.put('/v1/me/areas', { config: { access: agentOnly }, schema: { body: z.strictObject({ area_ids: areaIds(6) }), response: { 200: z.object({ areas: z.array(area) }) } } }, async (req) => {
    await profiles.saveAreas(userOf(req).id, req.body.area_ids);
    return { areas: (await profiles.agent(userOf(req).id)).areas };
  });

  const hosts = { roles: ['agent', 'landlord'] } as const;
  const hours = async (id: string) => { const h = await profiles.hours(id); return { gap_minutes: h.gap, hours: h.hours }; };
  app.get('/v1/me/inspection-hours', { config: { access: hosts }, schema: { response: { 200: hoursView } } }, async (req) => hours(userOf(req).id));
  app.put('/v1/me/inspection-hours', { config: { access: hosts }, schema: { description: 'Lagos time. Replaces the whole week; a day left out is closed.', body: hoursBody, response: { 200: hoursView } } }, async (req) => {
    await profiles.saveHours(userOf(req).id, req.body.hours, req.body.gap_minutes);
    return hours(userOf(req).id);
  });

  app.get('/v1/agents/:id', { config: { access: everyRole }, schema: { summary: 'An agent’s public page', params: uuidParam, response: { 200: agentPage } } }, async (req) => {
    const a = await profiles.publicAgent(userOf(req), req.params.id);
    return {
      id: a.user.id, first_name: a.user.firstName, last_name: a.user.lastName, about: a.profile.about, photo_url: a.profile.photoUrl, years_letting: a.profile.yearsLetting,
      agency_name: a.profile.showAgency ? (a.profile.agency?.name ?? null) : null, areas: a.profile.areas, verified_agent: a.verified, checks: a.checks.map(forPublic), homes: a.homes,
      rating: { average: a.rating.average, count: a.rating.count, breakdown: a.rating.breakdown },
    };
  });

  app.post('/v1/auth/number-change', {
    config: { access: everyRole, idempotent: true, rateLimit: 'auth_ip' },
    schema: {
      summary: 'Move the account to a new number',
      description: 'First send the new phone with a fresh X-Step-Up-Token: a code goes to it. Then send the challenge ID and code for a selfie session with the identity provider. When the selfie matches, the number moves, every session ends and payout account changes are frozen for 48 hours. An account with no identity check goes to manual review.',
      body: numberBody, response: { 200: numberAnswer },
    },
  }, async (req, reply) => {
    const { id } = userOf(req);
    const b = req.body;
    if ('phone' in b) await freshStepUp(req);
    return keyed.withProvider(req, reply, { owner: id, secret: true }, async () => {
      if ('phone' in b) return { status: 200, body: { status: 'code_sent', ...sentView(await numberChange.start(id, b.phone, b.channel)) } };
      const step = await numberChange.confirm(id, b.challenge_id, b.code);
      if (step instanceof AppError) return step;
      return { status: 200, body: step.status === 'manual_review' ? step : { status: step.status, provider_session_token: step.sessionToken } };
    });
  });
};

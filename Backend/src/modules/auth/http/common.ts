import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ROLES } from '../roles.js';
import { actorOf } from '../../../platform/http/request.js';
import { fail } from '../../../platform/errors/index.js';

export const everyRole = { roles: ROLES } as const;
/** Nigerian numbers in full international form only. */
export const phone = z.string().regex(/^\+234[789][01]\d{8}$/, 'must be a Nigerian mobile number starting +234').meta({ example: '+2348000000000' });
export const code = z.string().regex(/^\d{6}$/, 'six digits');
export const channel = z.enum(['sms', 'voice']);
export const role = z.enum(ROLES);
export const secretText = z.string().min(20).max(4_000);
export const platform = z.enum(['ios', 'android', 'web']);
const appVersion = z.string().regex(/^\d+(\.\d+){0,2}$/).max(20);
export const device = z.strictObject({
  id: z.uuid().describe('Made once per app installation and kept'), platform, app_version: appVersion.optional(), push_token: z.string().min(1).max(400).optional(),
});
export const when = z.iso.datetime();
export const signedIn = z.object({ access_token: z.string(), access_expires_at: when, refresh_token: z.string(), refresh_expires_at: when, role }).meta({ id: 'SignedIn' });
export const codeSent = { challenge_id: z.uuid(), resend_at: when, voice_available: z.boolean().describe('True once a text has been sent again or reported undelivered') };

/** Set by the CDN in front of the API. Shown to the user on the new-device notice; nothing is decided from it. */
export const ipCountry = (req: FastifyRequest): string | null => {
  const v = req.headers['cloudfront-viewer-country'];
  return typeof v === 'string' && /^[A-Z]{2}$/.test(v) ? v : null;
};
/** The signed-in app user. Routes that use it allow app roles only. */
export const userOf = (req: FastifyRequest) => {
  const a = actorOf(req);
  if (a.type !== 'user') throw fail('ROLE_NOT_ALLOWED');
  return a;
};

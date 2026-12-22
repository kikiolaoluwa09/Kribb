import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { IdentityFailure, IdentityProvider, IdentityResult } from '../../contracts/adapters.js';
import { newId } from '../../platform/ids.js';
import type { Clock } from '../../platform/time/index.js';
import { ProviderError } from '../guard.js';
import { postJson } from '../http.js';
import { SIGNATURE_MAX_AGE_MS, WebhookError } from '../webhook-signature.js';

const token = z.object({ token: z.string().min(1) });
const callback = z.object({
  signature: z.string(), timestamp: z.string(), ResultCode: z.string().optional(),
  PartnerParams: z.object({ job_id: z.string(), user_id: z.string() }),
});
const jobStatus = z.object({
  signature: z.string(), timestamp: z.string(), job_complete: z.boolean(), job_success: z.boolean().optional(),
  result: z.unknown().optional(),
});
const jobResult = z.object({
  ResultCode: z.string(), Actions: z.record(z.string(), z.unknown()).optional(),
  FullName: z.string().nullish(), IDType: z.string().nullish(), ExpirationDate: z.string().nullish(),
});

/** An allow-list: any code not named here is a refusal, so a new or unclear code can never approve somebody (G-54). */
const APPROVED = new Set(['0810', '0820']);
const UNDECIDED = new Set(['0812', '0814', '0815', '0822', '0824', '0825']);

const whyNot = (actions: Record<string, unknown>): IdentityFailure => {
  const bad = (name: RegExp) => Object.entries(actions).some(([k, v]) => name.test(k) && /^(failed|rejected|not verified|unable to determine)$/i.test(String(v)));
  if (bad(/Liveness|Selfie_Provided|Selfie_Check/i)) return 'blurry_photo';
  if (bad(/Compare/i)) return 'selfie_mismatch';
  if (bad(/Name/i)) return 'name_mismatch';
  return 'not_accepted';
};

/**
 * A ref is "<person>.<job>". The person ID is made up for each identity check and has no link to a Kribb account, so
 * the provider never learns ours; the selfie match reuses it to compare with the photo from that check.
 */
export const createSmileId = (o: { apiKey: string; partnerId: string; baseUrl: string; callbackUrl: string; clock: Clock }): IdentityProvider => {
  const base = o.baseUrl.replace(/\/$/, '');
  const sign = (timestamp: string) => createHmac('sha256', o.apiKey).update(timestamp).update(o.partnerId).update('sid_request').digest();
  const signed = () => { const timestamp = o.clock.now().toISOString(); return { partner_id: o.partnerId, timestamp, signature: sign(timestamp).toString('base64') }; };
  const genuine = (timestamp: string, signature: string) => {
    const given = Buffer.from(signature, 'base64');
    const expected = sign(timestamp);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const open = async (person: string, product: 'biometric_kyc' | 'authentication') => {
    const job = newId();
    const r = await postJson('identity', `${base}/token`, { ...signed(), user_id: person, job_id: job, product, callback_url: o.callbackUrl }, token);
    return { ref: `${person}.${job}`, sessionToken: r.token };
  };
  return {
    startSession: () => open(newId(), 'biometric_kyc'),
    startSelfieMatch: (i) => open(i.originalRef.split('.')[0]!, 'authentication'),
    verifyWebhook(raw, _headers) {
      let json: unknown;
      try { json = JSON.parse(raw.toString('utf8')); } catch { throw new WebhookError('malformed'); }
      const parsed = callback.safeParse(json);
      if (!parsed.success) throw new WebhookError('malformed');
      const { signature, timestamp, PartnerParams: p, ResultCode } = parsed.data;
      if (!genuine(timestamp, signature)) throw new WebhookError('bad_signature');
      const signedAt = new Date(timestamp);
      if (!(Math.abs(o.clock.now().getTime() - signedAt.getTime()) <= SIGNATURE_MAX_AGE_MS)) throw new WebhookError('stale');
      // The signature covers the time and our partner ID but not the rest of the body, so nothing else in it is believed.
      return { eventId: `${p.job_id}:${ResultCode ?? 'none'}`, type: 'identity.finished', signedAt, data: { ref: `${p.user_id}.${p.job_id}` } };
    },
    async getResult(ref): Promise<IdentityResult> {
      const [person, job] = ref.split('.');
      const r = await postJson('identity', `${base}/job_status`, { ...signed(), user_id: person, job_id: job, image_links: false, history: false }, jobStatus);
      if (!genuine(r.timestamp, r.signature) || Math.abs(o.clock.now().getTime() - new Date(r.timestamp).getTime()) > SIGNATURE_MAX_AGE_MS) throw new ProviderError('identity', 'unavailable', false);
      const none = { reason: null, method: null, legalName: null, expiresOn: null };
      const result = jobResult.safeParse(r.result);
      if (!r.job_complete || !result.success || UNDECIDED.has(result.data.ResultCode)) return { status: 'pending', ...none };
      const { ResultCode, Actions, FullName, IDType, ExpirationDate } = result.data;
      if (!APPROVED.has(ResultCode) || r.job_success !== true) return { status: 'failed', ...none, reason: whyNot(Actions ?? {}) };
      return {
        status: 'approved', reason: null, legalName: FullName?.trim() || null,
        method: /PASSPORT/i.test(IDType ?? '') ? 'passport' : /NIN/i.test(IDType ?? '') ? 'nin' : null,
        expiresOn: /^\d{4}-\d{2}-\d{2}$/.test(ExpirationDate ?? '') ? ExpirationDate! : null,
      };
    },
  };
};

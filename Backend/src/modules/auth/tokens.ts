import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { Env } from '../../platform/config/env.js';
import { sha256 } from '../../platform/crypto/index.js';
import { addMinutes, type Clock } from '../../platform/time/index.js';

/** What a token is for. Signed into the header, so one kind is never accepted as another. */
export type TokenKind = 'access' | 'step_up';
const MINUTES: Record<TokenKind, number> = { access: 15, step_up: 5 };
const TYP: Record<TokenKind, string> = { access: 'at+jwt', step_up: 'step-up+jwt' };
const claims = z.strictObject({ sub: z.uuid(), sid: z.uuid(), role: z.enum(['renter', 'landlord', 'agent', 'staff']), exp: z.int() });
export type Claims = z.infer<typeof claims>;

export interface Tokens {
  issue(kind: TokenKind, c: Omit<Claims, 'exp'>): { token: string; expiresAt: Date };
  /** Null for anything wrong with it: signature, kind, shape or age. */
  read(kind: TokenKind, token: string): Claims | null;
}

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
const json = (part: string): unknown => { try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; } };

export const createTokens = (env: Pick<Env, 'AUTH_SIGNING_KEY' | 'AUTH_PREVIOUS_SIGNING_KEY' | 'LOOKUP_HMAC_KEY'>, clock: Clock): Tokens => {
  const load = (seed: Buffer) => {
    const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
    const open = createPublicKey(key);
    return { key, open, kid: createHash('sha256').update(open.export({ format: 'der', type: 'spki' })).digest('hex').slice(0, 16) };
  };
  // Local work needs no extra key. Staging and production must set their own (env.ts).
  const current = load(env.AUTH_SIGNING_KEY ?? createHash('sha256').update('local-signing-key').update(env.LOOKUP_HMAC_KEY).digest());
  const accepted = new Map<string, KeyObject>([current, ...(env.AUTH_PREVIOUS_SIGNING_KEY ? [load(env.AUTH_PREVIOUS_SIGNING_KEY)] : [])].map((k) => [k.kid, k.open]));
  return {
    issue(kind, c) {
      const expiresAt = addMinutes(clock.now(), MINUTES[kind]);
      const text = `${b64({ alg: 'EdDSA', typ: TYP[kind], kid: current.kid })}.${b64({ ...c, exp: Math.floor(expiresAt.getTime() / 1000) })}`;
      return { token: `${text}.${sign(null, Buffer.from(text), current.key).toString('base64url')}`, expiresAt };
    },
    read(kind, token) {
      const [head, body, signature, ...extra] = token.split('.');
      if (!head || !body || !signature || extra.length > 0) return null;
      const h = z.object({ alg: z.literal('EdDSA'), typ: z.literal(TYP[kind]), kid: z.string() }).safeParse(json(head));
      const key = h.success ? accepted.get(h.data.kid) : undefined;
      if (!key || !verify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'))) return null;
      const c = claims.safeParse(json(body));
      return c.success && c.data.exp * 1000 > clock.now().getTime() ? c.data : null;
    },
  };
};

/** An opaque 256-bit secret, and the only form of it that is stored. */
export const newSecret = (): { value: string; hash: string } => { const value = randomBytes(32).toString('base64url'); return { value, hash: secretHash(value) }; };
export const secretHash = (value: string): string => sha256(value).toString('hex');

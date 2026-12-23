import { fail } from '../errors/index.js';
import type { Logger } from '../logger/index.js';
import type { Redis } from '../redis/index.js';

const MIN = 60;
export const RATE_LIMITS = {
  general: { max: 120, seconds: MIN, per: ['actor'] },
  console: { max: 300, seconds: MIN, per: ['actor'] },
  search: { max: 60, seconds: MIN, per: ['actor'] },
  messages: { max: 30, seconds: MIN, per: ['actor', 'deal'] },
  bids: { max: 10, seconds: 60 * MIN, per: ['actor', 'deal'] },
  payment_start: { max: 5, seconds: 60 * MIN, per: ['deal'] },
  otp_device: { max: 10, seconds: 60 * MIN, per: ['actor'] },
  otp_ip: { max: 50, seconds: 60 * MIN, per: ['ip'] },
  /** Generous: many phones share one address on Nigerian mobile networks. The per-number limits do the real work. */
  auth_ip: { max: 300, seconds: MIN, per: ['ip'] },
  public_preview: { max: 60, seconds: MIN, per: ['ip'] },
} as const satisfies Record<string, { max: number; seconds: number; per: readonly ('actor' | 'deal' | 'ip')[] }>;
export type RateLimitName = keyof typeof RATE_LIMITS;

const COUNT = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('TTL', KEYS[1])}`;

export type RateLimiter = (name: RateLimitName, who: { actor?: string; deal?: string; ip?: string }) => Promise<void>;

/** If Redis doesn't answer quickly the request goes through: a limiter outage must not take the API down. */
export const createRateLimiter = (d: { redis: Redis; prefix: string; logger: Logger; waitMs?: number }): RateLimiter => async (name, who) => {
  const { max, seconds, per } = RATE_LIMITS[name];
  const parts = per.map((p) => who[p]);
  if (parts.some((p) => !p)) throw new Error(`rate limit ${name} is missing ${per.join(' or ')}`);
  let timer: NodeJS.Timeout | undefined;
  const answer = await Promise.race([
    d.redis.eval(COUNT, 1, [d.prefix, 'rate', name, ...parts].join(':'), seconds) as Promise<[number, number]>,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), d.waitMs ?? 250); }),
  ]).catch(() => null).finally(() => clearTimeout(timer));
  if (!answer) return d.logger.warn('rate limiter unavailable', { reason: name });
  if (answer[0] > max) throw fail('RATE_LIMITED', { retry_after: Math.max(1, answer[1]) });
};

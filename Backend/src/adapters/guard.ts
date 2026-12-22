import type { Telemetry } from '../platform/telemetry/index.js';

/**
 * Raised by every adapter. `outcomeUnknown` means the provider may have acted: look it up by idempotency key
 * before sending again. `rejected` means it answered no, and asking again won't help.
 */
export class ProviderError extends Error {
  constructor(readonly provider: string, readonly kind: 'timeout' | 'unavailable' | 'rejected' | 'circuit_open', readonly outcomeUnknown: boolean, options?: { cause?: unknown }) {
    super(`${provider}: ${kind}`, options);
    this.name = 'ProviderError';
  }
}

export interface GuardOptions {
  provider: string;
  /** Methods that change nothing at the provider, so a timeout may be retried. */
  reads?: readonly string[];
  telemetry?: Pick<Telemetry, 'providerCalls'>;
  timeoutMs?: number; retries?: number; backoffMs?: number;
  breaker?: { failures: number; openMs: number };
  monotonic?: () => number;
}
export interface Breaker { isOpen(): boolean }

/**
 * Wraps an adapter with a 10-second timeout, retries with backoff and a circuit breaker.
 * A write is retried only when the provider certainly did not receive it. After a timeout the caller gets
 * `outcomeUnknown` and must check first, so nothing is ever sent twice blindly.
 */
export const guardAdapter = <T extends object>(adapter: T, o: GuardOptions): { adapter: T; breaker: Breaker } => {
  const now = o.monotonic ?? (() => performance.now());
  const limit = o.breaker ?? { failures: 5, openMs: 30_000 };
  let failures = 0;
  let openUntil = -Infinity;
  let trialRunning = false;
  const count = (method: string, result: string) => o.telemetry?.providerCalls.inc({ provider: o.provider, method, result });

  const attempt = async (method: string, call: () => Promise<unknown>): Promise<unknown> => {
    if (now() < openUntil || (failures >= limit.failures && trialRunning)) throw new ProviderError(o.provider, 'circuit_open', false);
    const trial = failures >= limit.failures; // after the wait, one call tests the water
    if (trial) trialRunning = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        call(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new ProviderError(o.provider, 'timeout', true)), o.timeoutMs ?? 10_000); }),
      ]);
      failures = 0;
      count(method, 'ok');
      return result;
    } catch (e) {
      const err = e instanceof ProviderError ? e : new ProviderError(o.provider, 'unavailable', true, { cause: e });
      if (err.kind === 'rejected') failures = 0;
      else if (++failures >= limit.failures) openUntil = now() + limit.openMs;
      count(method, err.kind);
      throw err;
    } finally {
      clearTimeout(timer);
      if (trial) trialRunning = false;
    }
  };

  const wrapped = new Proxy(adapter, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key, target);
      // Signature checks run locally and synchronously.
      if (typeof member !== 'function' || typeof key !== 'string' || key === 'verifyWebhook') return typeof member === 'function' ? (member.bind(target) as unknown) : member;
      return async (...args: unknown[]) => {
        for (let tries = 0; ; tries++) {
          try {
            return await attempt(key, async () => member.apply(target, args) as unknown);
          } catch (e) {
            const err = e as ProviderError;
            const retryable = err.kind !== 'rejected' && err.kind !== 'circuit_open' && (!err.outcomeUnknown || o.reads?.includes(key));
            if (!retryable || tries >= (o.retries ?? 2)) throw err;
            await new Promise((r) => setTimeout(r, (o.backoffMs ?? 250) * 2 ** tries));
          }
        }
      };
    },
  });
  return { adapter: wrapped, breaker: { isOpen: () => now() < openUntil } };
};

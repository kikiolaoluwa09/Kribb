import type { Role, Session, StaffRole } from '../../contracts/index.js';
import type { RateLimitName } from './rate-limit.js';

/** Every route states who may call it. A route without this fails at start-up. */
export type Access = 'public' | 'webhook' | { roles: readonly Role[] } | { staff: readonly StaffRole[] };
export interface RouteConfig {
  access: Access;
  /** Required on every POST: true when it creates or moves money or state. */
  idempotent?: boolean;
  /** On top of the general limit. */
  rateLimit?: RateLimitName;
  /** Suspended accounts may still call it (4.4). */
  allowSuspended?: boolean;
}

declare module 'fastify' {
  interface FastifyContextConfig extends Partial<RouteConfig> { url?: string }
  interface FastifyRequest { session: Session | null }
}

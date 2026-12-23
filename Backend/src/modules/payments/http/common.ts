import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { fail } from '../../../platform/errors/index.js';
import { actorOf } from '../../../platform/http/request.js';
import type { Staff } from '../reconciliation.js';
import type { User } from '../store.js';

/** Every role reaches the policy, which is what tells an agent why not. */
export const everyRole = { roles: ['renter', 'landlord', 'agent'] } as const;
export const renter = { roles: ['renter'] } as const;
export const landlord = { roles: ['landlord'] } as const;
export const agent = { roles: ['agent'] } as const;
export const earners = { roles: ['landlord', 'agent'] } as const;
export const userOf = (req: FastifyRequest): User => { const a = actorOf(req); if (a.type !== 'user') throw fail('ROLE_NOT_ALLOWED'); return a; };
export const staffOf = (req: FastifyRequest): Staff => { const a = actorOf(req); if (a.type !== 'staff') throw fail('ROLE_NOT_ALLOWED'); return a; };
export const when = z.iso.datetime();
export const day = z.iso.date();
export const empty = z.strictObject({});
export const reasonText = z.string().trim().min(1).max(500);

import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorOf } from '../../../platform/http/request.js';
import { fail } from '../../../platform/errors/index.js';
import type { Staff, User } from '../store.js';

export const landlord = { roles: ['landlord'] } as const;
export const manager = { roles: ['landlord', 'agent'] } as const;
export const renter = { roles: ['renter'] } as const;
export const everyRole = { roles: ['renter', 'landlord', 'agent'] } as const;
export const reviewer = { staff: ['listing_reviewer'] } as const;
export const empty = z.strictObject({});
export const userOf = (req: FastifyRequest): User => { const a = actorOf(req); if (a.type !== 'user') throw fail('ROLE_NOT_ALLOWED'); return a; };
export const staffOf = (req: FastifyRequest): Staff => { const a = actorOf(req); if (a.type !== 'staff') throw fail('ROLE_NOT_ALLOWED'); return a; };

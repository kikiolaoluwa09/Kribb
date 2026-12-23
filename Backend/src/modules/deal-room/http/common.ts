import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Uuid } from '../../../contracts/index.js';
import type { AppContext } from '../../../context.js';
import { fail } from '../../../platform/errors/index.js';
import { actorOf } from '../../../platform/http/request.js';
import { wireMoney, toWire } from '../../../platform/money/index.js';
import type { ListingSummary } from '../../../contracts/index.js';
import type { User } from '../room.js';

export const landlord = { roles: ['landlord'] } as const;
export const agent = { roles: ['agent'] } as const;
export const renter = { roles: ['renter'] } as const;
export const host = { roles: ['landlord', 'agent'] } as const;
export const everyRole = { roles: ['renter', 'landlord', 'agent'] } as const;
export const empty = z.strictObject({});
export const userOf = (req: FastifyRequest): User => { const a = actorOf(req); if (a.type !== 'user') throw fail('ROLE_NOT_ALLOWED'); return a; };
export const when = z.iso.datetime();
export const day = z.iso.date();
export const reason = z.string().trim().min(1).max(500);

/** A home as anyone may see it: no address and no exact pin (R10). */
export const homeBrief = z.object({ id: z.uuid(), title: z.string(), area_name: z.string(), bedrooms: z.int().nullable(), bathrooms: z.int().nullable(), annual_rent: wireMoney.nullable() }).meta({ id: 'HomeBrief' });
export const toHome = (l: ListingSummary): z.infer<typeof homeBrief> => ({ id: l.id, title: l.title, area_name: l.areaName, bedrooms: l.bedrooms, bathrooms: l.bathrooms, annual_rent: l.annualRent === null ? null : toWire(l.annualRent) });
export const homesOf = async (ctx: AppContext, ids: Uuid[]): Promise<Map<Uuid, ListingSummary>> => new Map((await ctx.ports.listings.summaries(ids)).map((l) => [l.id, l]));
/** First names only, and a renter's only if they agreed to show it. */
export const nameOf = async (ctx: AppContext, id: Uuid): Promise<string | null> => { const u = await ctx.ports.identity.getUser(id); return u && (u.showFirstName || u.roles.includes('agent')) ? u.firstName : null; };
export const iso = (d: Date | null): string | null => d?.toISOString() ?? null;

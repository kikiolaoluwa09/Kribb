import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Actor, Role, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import type { Accounts, UserRow } from './accounts.js';
import { current, inForce, readChecks, verifiedAgent, type CheckRow } from './verified.js';

export const PHOTO = 'agent_photo';
const PUBLIC_CHECKS = ['phone', 'identity', 'lasrera'];
const HOMES_SHOWN = 50;
const { users: u, renterProfiles: rp, agentProfiles: ap, agentAreas: aa, areas, inspectionHours: ih, agencies } = schema;

export const createProfiles = (ctx: AppContext, accounts: Accounts) => {
  const checks = readChecks(ctx);
  const photoUrl = (key: string | null | undefined) => (key ? `${ctx.env.PUBLIC_MEDIA_URL?.replace(/\/$/, '') ?? ''}/${key}` : null);

  const me = async (id: Uuid, tx?: Tx) => {
    const [user, rows, legal] = await Promise.all([accounts.must(id, tx), checks.all({ type: 'user', id }, tx), ctx.config.getConfig('app.legal_versions', ctx.clock.now())]);
    return { user, verified: verifiedAgent(rows, ctx.clock.now()), termsCurrent: user.termsVersion === legal.terms && user.privacyVersion === legal.privacy };
  };

  const update = async (id: Uuid, set: { firstName?: string; lastName?: string; email?: string | null; showFirstName?: boolean; shareUsageData?: boolean }) => ctx.db.tx(async (tx) => {
    const [user] = await q(tx).select().from(u).where(eq(u.id, id)).for('update');
    const renamed = (['firstName', 'lastName'] as const).filter((k) => set[k] !== undefined && set[k] !== user![k]);
    if (renamed.length > 0 && (await checks.all({ type: 'user', id }, tx)).some((c) => c.kind === 'identity' && inForce(c, ctx.clock.now()))) {
      // The identity check vouches for these exact names, and payouts are matched against them (G-57).
      throw invalidField(renamed[0] === 'firstName' ? 'first_name' : 'last_name', 'fixed_by_identity_check');
    }
    if (Object.keys(set).length > 0) await q(tx).update(u).set(set).where(eq(u.id, id));
  });

  const addRole = async (tx: Tx, actor: Extract<Actor, { type: 'user' }>, role: Role, ip: string) => {
    const [user] = await q(tx).select().from(u).where(eq(u.id, actor.id)).for('update');
    if (user!.roles.includes(role)) return;
    const roles = [...user!.roles, role];
    await q(tx).update(u).set({ roles }).where(eq(u.id, actor.id));
    if (role === 'agent') await q(tx).insert(ap).values({ userId: actor.id }).onConflictDoNothing();
    await ctx.audit(tx, { actor, action: 'user.role_added', entity: { type: 'user', id: actor.id }, before: { roles: user!.roles }, after: { roles }, ip });
    await ctx.emit(tx, { type: 'user.role_added', aggregate: 'user', aggregateId: actor.id, payload: { user_id: actor.id, role } });
  };

  const areasByIds = async (ids: readonly Uuid[], tx?: Tx) => {
    const found = ids.length === 0 ? [] : await ctx.db.on(tx).select({ id: areas.id, name: areas.name, lga: areas.lga }).from(areas).where(inArray(areas.id, [...ids]));
    return ids.flatMap((id) => found.find((a) => a.id === id) ?? []);
  };
  const mustExist = async (ids: Uuid[], tx: Tx) => {
    if (new Set(ids).size !== ids.length) throw invalidField('area_ids', 'repeated');
    if ((await areasByIds(ids, tx)).length !== ids.length) throw invalidField('area_ids', 'unknown');
  };

  const preferences = async (id: Uuid) => {
    const [row] = await ctx.db.primary.select().from(rp).where(eq(rp.userId, id));
    return row ? { ...row, areas: await areasByIds(row.areas) } : null;
  };
  const savePreferences = (id: Uuid, v: Omit<typeof rp.$inferInsert, 'userId' | 'areas'> & { areas: Uuid[]; shareWithAgents: boolean }) => ctx.db.tx(async (tx) => {
    await mustExist(v.areas, tx);
    await q(tx).insert(rp).values({ userId: id, ...v }).onConflictDoUpdate({ target: rp.userId, set: v });
    await ctx.emit(tx, { type: 'renter_preferences.updated', aggregate: 'user', aggregateId: id, payload: { user_id: id, share_with_agents: v.shareWithAgents } });
  });

  const agent = async (id: Uuid) => {
    const [row] = await ctx.db.primary.select().from(ap).where(eq(ap.userId, id));
    const [mine, agency] = await Promise.all([
      ctx.db.primary.select({ id: areas.id, name: areas.name, lga: areas.lga }).from(aa).innerJoin(areas, eq(areas.id, aa.areaId)).where(eq(aa.agentId, id)).orderBy(asc(areas.name)),
      row?.agencyId ? ctx.db.primary.select({ id: agencies.id, name: agencies.name }).from(agencies).where(eq(agencies.id, row.agencyId)) : [],
    ]);
    return { about: row?.about ?? null, photoUrl: photoUrl(row?.photoKey), yearsLetting: row?.yearsLetting ?? null, showAgency: row?.showAgency ?? true, agency: agency[0] ?? null, areas: mine };
  };
  const updateAgent = (id: Uuid, set: { about?: string | null; showAgency?: boolean; yearsLetting?: number | null }, photo: Uuid | null | undefined) => ctx.db.tx(async (tx) => {
    // Naming the upload means it has finished. The photo appears once it has been scanned and cleaned.
    if (photo) await ctx.uploads.complete({ owner: id, media_id: photo, purpose: PHOTO }, tx);
    const all = { ...set, ...(photo === null ? { photoKey: null } : {}) };
    await q(tx).insert(ap).values({ userId: id, ...all }).onConflictDoUpdate({ target: ap.userId, set: Object.keys(all).length > 0 ? all : { userId: id } });
  });
  const photoReady = async (owner: Uuid, mediaId: Uuid) => {
    await ctx.db.primary.update(ap).set({ photoKey: await ctx.uploads.readyKey(mediaId) }).where(eq(ap.userId, owner));
  };
  const saveAreas = (id: Uuid, ids: Uuid[]) => ctx.db.tx(async (tx) => {
    await q(tx).select({ id: u.id }).from(u).where(eq(u.id, id)).for('update');
    await mustExist(ids, tx);
    await q(tx).delete(aa).where(eq(aa.agentId, id));
    await q(tx).insert(aa).values(ids.map((areaId) => ({ agentId: id, areaId })));
  });

  const hours = async (id: Uuid) => {
    const [rows, [profile]] = await Promise.all([
      ctx.db.primary.select().from(ih).where(eq(ih.userId, id)).orderBy(asc(ih.weekday)), ctx.db.primary.select({ gap: ap.inspectionGapMin }).from(ap).where(eq(ap.userId, id)),
    ]);
    return { hours: rows.map((r) => ({ weekday: r.weekday, opens: r.opens!.slice(0, 5), closes: r.closes!.slice(0, 5) })), gap: profile?.gap ?? 30 };
  };
  /** The gap lives on agent_profiles, which is the only column for it; a landlord gets a row there too, never shown publicly (G-58). */
  const saveHours = (id: Uuid, rows: { weekday: number; opens: string; closes: string }[], gap: number) => ctx.db.tx(async (tx) => {
    await q(tx).insert(ap).values({ userId: id, inspectionGapMin: gap }).onConflictDoUpdate({ target: ap.userId, set: { inspectionGapMin: gap } });
    await q(tx).delete(ih).where(eq(ih.userId, id));
    if (rows.length > 0) await q(tx).insert(ih).values(rows.map((r) => ({ userId: id, ...r })));
  });

  /** What any signed-in person may see of an agent. No number, no email, no address (R10). */
  const publicAgent = async (viewer: Actor, id: Uuid) => {
    const now = ctx.clock.now();
    const user: UserRow | null = await accounts.byId(id);
    if (!user?.roles.includes('agent') || user.status !== 'active') throw fail('NOT_FOUND');
    const [profile, rows, rating, listingIds] = await Promise.all([agent(id), checks.all({ type: 'user', id }), ctx.ports.reviews.summary(id), ctx.ports.mandates.activeListingIds(id)]);
    const homes = await Promise.all(listingIds.slice(0, HOMES_SHOWN).map(async (listingId) => {
      if (!(await ctx.ports.listings.isVisibleTo(viewer, listingId, now))) return [];
      const l = await ctx.ports.listings.getForDeal(listingId);
      return l?.status === 'live' ? [{ id: l.id, title: l.title, area_name: l.areaName }] : [];
    }));
    const good: CheckRow[] = current(rows, now).filter((c) => PUBLIC_CHECKS.includes(c.kind) && inForce(c, now));
    return { user, profile, checks: good, verified: verifiedAgent(rows, now), rating, homes: homes.flat() };
  };

  const devices = (id: Uuid) => ctx.db.primary.select().from(schema.devices).where(eq(schema.devices.userId, id)).orderBy(asc(schema.devices.createdAt));
  /** Forgets a device and signs it out. */
  const removeDevice = (userId: Uuid, id: Uuid) => ctx.db.tx(async (tx) => {
    const { sessions: s, devices: d } = schema;
    const mine = await q(tx).select({ id: d.id }).from(d).where(and(eq(d.id, id), eq(d.userId, userId)));
    if (mine.length === 0) throw fail('NOT_FOUND');
    await q(tx).update(s).set({ revokedAt: ctx.clock.now() }).where(and(eq(s.deviceId, id), isNull(s.revokedAt)));
    await q(tx).update(s).set({ deviceId: null }).where(eq(s.deviceId, id));
    await q(tx).delete(d).where(eq(d.id, id));
  });
  return { me, update, addRole, preferences, savePreferences, agent, updateAgent, photoReady, saveAreas, hours, saveHours, publicAgent, devices, removeDevice };
};
export type Profiles = ReturnType<typeof createProfiles>;

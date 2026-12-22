import { and, desc, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import type { Role, SessionPort, StaffRole, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, type AppError } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { addDays, addMinutes } from '../../platform/time/index.js';
import { newSecret, secretHash, type Tokens } from './tokens.js';

export interface DeviceInfo { id: Uuid; platform: 'ios' | 'android' | 'web'; app_version?: string | undefined; push_token?: string | null | undefined }
export interface SignedIn { access_token: string; access_expires_at: string; refresh_token: string; refresh_expires_at: string; role: Role }

const REFRESH_DAYS = 60;
export const STAFF_IDLE_MINUTES = 30;
/** Old tokens remembered per session for reuse detection. Reuse of an even older one is refused, but raises no alert. */
const REMEMBERED = 200;
const s = schema.sessions;
const d = schema.devices;
const u = schema.users;

export const createSessions = (ctx: AppContext, tokens: Tokens) => {
  const access = (userId: Uuid, sessionId: Uuid, role: Role) => {
    const { token, expiresAt } = tokens.issue('access', { sub: userId, sid: sessionId, role });
    return { access_token: token, access_expires_at: expiresAt.toISOString(), role };
  };

  /** One row per app installation and account. A push token belongs to whoever registered it last. */
  const saveDevice = async (tx: Tx, userId: Uuid, i: DeviceInfo): Promise<{ id: Uuid; isNew: boolean }> => {
    const now = ctx.clock.now();
    if (i.push_token) await q(tx).update(d).set({ pushToken: null }).where(and(eq(d.pushToken, i.push_token), or(ne(d.userId, userId), ne(d.installationId, i.id))));
    const id = newId();
    const [row] = await q(tx).insert(d).values({ id, userId, installationId: i.id, platform: i.platform, appVersion: i.app_version ?? null, pushToken: i.push_token ?? null, createdAt: now, lastSeenAt: now })
      .onConflictDoUpdate({ target: [d.userId, d.installationId], set: { platform: i.platform, lastSeenAt: now, ...(i.app_version ? { appVersion: i.app_version } : {}), ...(i.push_token !== undefined ? { pushToken: i.push_token } : {}) } })
      .returning({ id: d.id });
    return { id: row!.id, isNew: row!.id === id };
  };

  const open = async (tx: Tx, i: { userId: Uuid; roles: Role[]; device: DeviceInfo; ipCountry: string | null; challengeId: Uuid; firstEver?: boolean }): Promise<SignedIn & { sessionId: Uuid }> => {
    const now = ctx.clock.now();
    const device = await saveDevice(tx, i.userId, i.device);
    const [last] = await q(tx).select({ role: s.activeRole }).from(s).where(eq(s.userId, i.userId)).orderBy(desc(s.lastSeenAt)).limit(1);
    const role = i.roles.find((r) => r === last?.role) ?? i.roles[0]!;
    // Signing in again on the same installation replaces its old session.
    await q(tx).update(s).set({ revokedAt: now }).where(and(eq(s.deviceId, device.id), isNull(s.revokedAt)));
    const refresh = newSecret();
    const sessionId = newId();
    const expiresAt = addDays(now, REFRESH_DAYS);
    await q(tx).insert(s).values({ id: sessionId, userId: i.userId, activeRole: role, deviceId: device.id, refreshTokenHash: refresh.hash, expiresAt, ipCountry: i.ipCountry, lastSeenAt: now, createdAt: now });
    if (device.isNew && !i.firstEver) {
      await ctx.emit(tx, { type: 'security.new_device', aggregate: 'user', aggregateId: i.userId, audience: [i.userId], payload: { user_id: i.userId, device_id: device.id, challenge_id: i.challengeId, ip_country: i.ipCountry } });
      ctx.telemetry.auth.inc({ event: 'new_device' });
    }
    ctx.telemetry.auth.inc({ event: 'signed_in' });
    return { ...access(i.userId, sessionId, role), refresh_token: refresh.value, refresh_expires_at: expiresAt.toISOString(), sessionId };
  };

  /** Swaps the refresh token in one statement, so only one of two simultaneous calls can win. Return the refusal; don't throw it. */
  const refresh = async (tx: Tx, token: string, ipCountry: string | null): Promise<SignedIn | AppError> => {
    const now = ctx.clock.now();
    const old = secretHash(token);
    const next = newSecret();
    const expiresAt = addDays(now, REFRESH_DAYS);
    const [row] = await q(tx).update(s).set({
      refreshTokenHash: next.hash, previousTokenHashes: sql`(ARRAY[${old}]::text[] || ${s.previousTokenHashes})[1:${sql.raw(String(REMEMBERED))}]`,
      expiresAt, lastSeenAt: now, ...(ipCountry ? { ipCountry } : {}),
    }).where(and(eq(s.refreshTokenHash, old), isNull(s.revokedAt), gt(s.expiresAt, now))).returning();
    if (row) {
      const [user] = await q(tx).select({ status: u.status }).from(u).where(eq(u.id, row.userId));
      if (user?.status !== 'active' && user?.status !== 'suspended') throw fail('ACCOUNT_SUSPENDED');
      if (row.deviceId) await q(tx).update(d).set({ lastSeenAt: now }).where(eq(d.id, row.deviceId));
      return { ...access(row.userId, row.id, row.activeRole as Role), refresh_token: next.value, refresh_expires_at: expiresAt.toISOString() };
    }
    const [reused] = await q(tx).update(s).set({ revokedAt: now }).where(and(sql`${s.previousTokenHashes} @> ARRAY[${old}]::text[]`, isNull(s.revokedAt))).returning();
    if (!reused) throw fail('UNAUTHENTICATED');
    await ctx.emit(tx, { type: 'security.session_revoked', aggregate: 'user', aggregateId: reused.userId, audience: [reused.userId], payload: { user_id: reused.userId, session_id: reused.id, reason: 'refresh_reused' } });
    await ctx.audit(tx, { actor: { type: 'system', job: 'auth.refresh' }, action: 'session.revoked', entity: { type: 'session', id: reused.id }, reason: 'refresh_reused' });
    ctx.telemetry.auth.inc({ event: 'refresh_reused' });
    return fail('UNAUTHENTICATED');
  };

  const switchRole = async (tx: Tx, userId: Uuid, sessionId: Uuid, role: Role) => {
    const [user] = await q(tx).select({ roles: u.roles }).from(u).where(eq(u.id, userId));
    if (!user?.roles.includes(role)) throw fail('ROLE_NOT_ALLOWED');
    await q(tx).update(s).set({ activeRole: role, lastSeenAt: ctx.clock.now() }).where(eq(s.id, sessionId));
    return access(userId, sessionId, role);
  };

  const revoke = (tx: Tx, sessionId: Uuid) => q(tx).update(s).set({ revokedAt: ctx.clock.now() }).where(and(eq(s.id, sessionId), isNull(s.revokedAt)));
  const revokeAll = (userId: Uuid, tx?: Tx) => ctx.db.on(tx).update(s).set({ revokedAt: ctx.clock.now() }).where(and(eq(s.userId, userId), isNull(s.revokedAt)));

  const st = schema.staffSessions;
  const su = schema.staffUsers;
  const liveStaff = (id: Uuid) => {
    const now = ctx.clock.now();
    return and(eq(st.id, id), isNull(st.revokedAt), gt(st.expiresAt, now), gt(st.lastSeenAt, addMinutes(now, -STAFF_IDLE_MINUTES)));
  };
  const port: SessionPort = {
    /** The signature proves who issued the token. The database decides whether it still counts, on every request. */
    async verify(token, o) {
      const c = tokens.read('access', token);
      if (!c) return null;
      const now = ctx.clock.now();
      if (c.role === 'staff') {
        const [row] = await ctx.db.primary.select({ roles: su.roles, status: su.status, seen: st.lastSeenAt }).from(st).innerJoin(su, eq(su.id, st.staffId))
          .where(and(o?.allowRevoked ? eq(st.id, c.sid) : liveStaff(c.sid), eq(st.staffId, c.sub)));
        if (row?.status !== 'active') return null;
        if (row.seen! < addMinutes(now, -1) && !o?.allowRevoked) await ctx.db.primary.update(st).set({ lastSeenAt: now }).where(eq(st.id, c.sid));
        return { actor: { type: 'staff', id: c.sub, roles: (row.roles ?? []) as StaffRole[], sessionId: c.sid }, accountStatus: 'active' };
      }
      const [row] = await ctx.db.primary.select({ role: s.activeRole, status: u.status, roles: u.roles }).from(s).innerJoin(u, eq(u.id, s.userId))
        .where(and(eq(s.id, c.sid), eq(s.userId, c.sub), o?.allowRevoked ? undefined : and(isNull(s.revokedAt), gt(s.expiresAt, now))));
      // After a role switch the older token stops working, so one session never acts in two roles.
      if (!row || row.role !== c.role || !row.roles.includes(c.role)) return null;
      return { actor: { type: 'user', id: c.sub, role: c.role, sessionId: c.sid }, accountStatus: row.status };
    },
    async isLive(id) {
      const [row] = await ctx.db.primary.select({ status: u.status }).from(s).innerJoin(u, eq(u.id, s.userId)).where(and(eq(s.id, id), isNull(s.revokedAt), gt(s.expiresAt, ctx.clock.now())));
      if (row) return row.status === 'active';
      return (await ctx.db.primary.select({ id: st.id }).from(st).where(liveStaff(id))).length > 0;
    },
    async verifyStepUp(token, actor) {
      const c = tokens.read('step_up', token);
      return c !== null && actor.type === 'user' && c.sub === actor.id && c.sid === actor.sessionId;
    },
  };
  return { open, refresh, switchRole, revoke, revokeAll, saveDevice, port };
};
export type Sessions = ReturnType<typeof createSessions>;

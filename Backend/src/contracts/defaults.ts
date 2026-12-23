import { and, eq } from 'drizzle-orm';
import type { Crypto } from '../platform/crypto/index.js';
import { maskPhone } from '../platform/crypto/index.js';
import { schema, type Db } from '../platform/db/index.js';
import type { Config } from '../platform/config/index.js';
import type { Logger } from '../platform/logger/index.js';
import { bps } from '../platform/money/index.js';
import type { Clock } from '../platform/time/index.js';
import type {
  CasePort, CheckKind, CheckView, CommsPort, DealPort, IdentityPort, ListingPort, PaymentsPort, PayoutAccountPort, Ports, Role, SettlementPort,
  TermsPort, UserSummary, VerificationPort,
} from './index.js';

export class NotBoundError extends Error {
  constructor(port: string, method: string) { super(`${port}.${method}: port not bound`); this.name = 'NotBoundError'; }
}
/** Every method rejects. Used where pretending to work would be dangerous. */
const notBound = <T extends object>(port: string, implemented: Partial<T> = {}): T =>
  new Proxy(implemented as T, {
    get: (target, key) => Reflect.get(target, key) ?? (typeof key === 'string' && key !== 'then' ? async () => { throw new NotBoundError(port, key); } : undefined),
  });

/** Safe stand-ins, so each module can run before the ones after it exist. None moves money, grants access or reveals data. */
export const createDefaultPorts = (d: { db: Db; crypto: Crypto; config: Config; clock: Clock; logger: Logger; production: boolean }): Ports => {
  const { users, devices, verificationChecks: checks } = schema;
  const one = async (where: ReturnType<typeof eq>, tx?: Parameters<Db['on']>[0]) => (await d.db.on(tx).select().from(users).where(where))[0];
  const summary = (u: typeof users.$inferSelect | undefined): UserSummary | null =>
    u ? { id: u.id, firstName: u.firstName, lastName: u.lastName, roles: u.roles as Role[], status: u.status, showFirstName: u.showFirstName } : null;
  const phoneOf = async (id: string) => {
    const u = await one(eq(users.id, id));
    if (!u) throw new Error('no such user');
    return d.crypto.decryptPhone(u.phoneEnc);
  };
  const listChecks = async (s: { type: 'user' | 'listing'; id: string }): Promise<CheckView[]> =>
    (await d.db.primary.select().from(checks).where(and(eq(checks.subjectType, s.type), eq(checks.subjectId, s.id))))
      .map((c) => ({ id: c.id, kind: c.kind as CheckKind, status: c.status as CheckView['status'], checkedAt: c.checkedAt, expiresAt: c.expiresAt }));
  const isApproved = async (s: { type: 'user' | 'listing'; id: string }, kind: CheckKind, at: Date) =>
    (await listChecks(s)).some((c) => c.kind === kind && c.status === 'approved' && (!c.expiresAt || c.expiresAt > at));

  return {
    sessions: { verify: async () => null, isLive: async () => false, verifyStepUp: async () => false },
    identity: notBound<IdentityPort>('identity', {
      getUser: async (id, tx) => summary(await one(eq(users.id, id), tx)),
      findByPhone: async (e164) => summary(await one(eq(users.phoneHash, d.crypto.phoneHash(e164)))),
      revealPhone: (id) => phoneOf(id),
      maskedPhone: async (id) => maskPhone(await phoneOf(id)),
      preferences: async () => null,
      inspectionHours: async () => ({ gapMinutes: 30, hours: [] }),
      agentAreas: async () => [],
      contactChannels: async (id) => ({
        email: (await one(eq(users.id, id)))?.email ?? null,
        pushTokens: (await d.db.primary.select().from(devices).where(eq(devices.userId, id))).flatMap((x) => (x.pushToken ? [{ deviceId: x.id, token: x.pushToken }] : [])),
      }),
      verifiedLegalName: async (id) => {
        const u = await one(eq(users.id, id));
        return u && (await isApproved({ type: 'user', id }, 'identity', d.clock.now())) ? `${u.firstName} ${u.lastName}` : null;
      },
    }),
    verification: notBound<VerificationPort>('verification', {
      listChecks, isApproved,
      isVerifiedAgent: async (id, at) => (await isApproved({ type: 'user', id }, 'identity', at)) && isApproved({ type: 'user', id }, 'lasrera', at),
    }),
    listings: notBound<ListingPort>('listings'),
    sponsored: { activeBoosts: async () => new Set(), boostedIds: async () => [] },
    mandates: { active: async () => null, forDeal: async () => null, activeListingIds: async () => [] },
    inspections: { hasConfirmed: async () => false, hasConfirmedOnDeal: async () => false, hasCompletedOnDeal: async () => false, forViewer: async () => null },
    deals: notBound<DealPort>('deals', { get: async () => null, isParty: async () => null, acceptedBid: async () => null, getBid: async () => null, openDealIds: async () => [], openOnListing: async () => [], idsInStatus: async () => [] }),
    terms: notBound<TermsPort>('terms'),
    payments: notBound<PaymentsPort>('payments'),
    settlement: notBound<SettlementPort>('settlement'),
    payoutAccounts: notBound<PayoutAccountPort>('payoutAccounts', {
      hasActive: async () => false,
      // Development only. In production a number change must fail rather than go through without the freeze.
      ...(d.production ? {} : { freezeChanges: async () => d.logger.info('payout changes not frozen: payoutAccounts is not bound') }),
    }),
    // true: nothing can be released until the case module can say there is no open case.
    cases: notBound<CasePort>('cases', { blocksRelease: async () => true, blockingKinds: async () => [], getDecision: async () => null }),
    // The rows are the record of who approved what, whichever module wrote them. 12 binds the port with the console.
    approvals: {
      get: async (id, tx) => {
        const [a] = await d.db.on(tx).select().from(schema.approvalRequests).where(eq(schema.approvalRequests.id, id));
        return a ? { id: a.id, kind: a.kind, payload: a.payload, status: a.status, makerId: a.makerId, checkerId: a.checkerId } : null;
      },
    },
    entitlements: {
      // G-40: the free plan's limits are not in prompt 00, so these are the tightest that still let a person list.
      planFor: async () => ({ plan: 'free', endsAt: null, limits: { live_listings: 1, boosts_per_30d: 0, refresh_slots: 0, seats: 0 } }),
      directFeeBps: async (_id, at) => bps((await d.config.getConfig('fees.direct_bps', at)).free),
      can: async () => ({ allowed: false, cheapestPlan: 'unavailable' }),
    },
    reviews: { summary: async () => ({ average: null, count: 0, breakdown: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } }) },
    comms: notBound<CommsPort>('comms', d.production ? {} : {
      sendTransactionalEmail: async (i) => d.logger.info('email not sent: comms is not bound', { template: i.template }),
    }),
  };
};

export interface PortRegistry {
  /** Stable objects: a module may keep a reference before the real port is bound. */
  ports: Ports;
  bind<K extends keyof Ports>(this: void, name: K, implementation: Ports[K]): void;
  unbound(this: void): (keyof Ports)[];
}
export const createPortRegistry = (defaults: Ports): PortRegistry => {
  const current: Ports = { ...defaults };
  const bound = new Set<keyof Ports>();
  const names = Object.keys(defaults) as (keyof Ports)[];
  const follow = (name: keyof Ports) => new Proxy({}, {
    get: (_, key) => {
      const target = current[name];
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === 'function' ? (member.bind(target) as unknown) : member;
    },
  });
  return {
    ports: Object.fromEntries(names.map((n) => [n, follow(n)])) as unknown as Ports,
    bind(name, implementation) {
      if (bound.has(name)) throw new Error(`port ${name} is already bound`);
      bound.add(name);
      current[name] = implementation;
    },
    unbound: () => names.filter((n) => !bound.has(n)),
  };
};

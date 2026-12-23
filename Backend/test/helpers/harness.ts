import { afterAll, beforeAll } from 'vitest';
import type { Adapters } from '../../src/adapters/index.js';
import { buildApp } from '../../src/app.js';
import { createContext, type AppContext, type KribbModule } from '../../src/context.js';
import { FakeEmail } from '../../src/adapters/email/fake.js';
import { FakeIdentity } from '../../src/adapters/identity/fake.js';
import { FakeSms } from '../../src/adapters/sms/fake.js';
import { FakePaymentPartner } from '../../src/adapters/payment-partner/fake.js';
import { seedReference } from '../../src/platform/db/seed.js';
import { createDb } from '../../src/platform/db/index.js';
import type { App } from '../../src/platform/http/app.js';
import type { Logger } from '../../src/platform/logger/index.js';
import { FakeStorage } from '../../src/platform/storage/fake.js';
import { TestClock } from '../clock.js';
import { createFactories, type Factories } from '../factories/index.js';
import { World } from '../fakes/ports.js';
import { TestSessions } from '../fakes/sessions.js';
import { createTestDatabase, testEnv, type TestDatabase } from './env.js';

export interface Harness {
  ctx: AppContext; app: App; clock: TestClock; world: World; sessions: TestSessions; make: Factories; storage: FakeStorage; partner: FakePaymentPartner;
  database: TestDatabase; baseUrl: string;
  /** The stand-ins themselves, without the guard around them. */
  sms: FakeSms; identity: FakeIdentity; email: FakeEmail;
}
export interface HarnessOptions {
  modules?: KribbModule[]; http?: boolean; workers?: boolean; fakes?: Partial<Adapters>;
  /** Off for a test that binds the module's real ports itself. */
  bindWorld?: boolean; heartbeatMs?: number;
  /** On for tests of the auth module, which binds the real session port. */
  realSessions?: boolean; env?: NodeJS.ProcessEnv; logger?: Logger;
}

/** Ports the real modules bind, so the test world leaves them alone. */
const BINDS: Record<string, string[]> = { listings: ['listings'], 'deal-room': ['mandates', 'inspections', 'deals'], terms: ['terms'], payments: ['payments', 'settlement', 'payoutAccounts', 'approvals'], cases: ['cases'] };

/** The whole application on its own database, with a test clock and controllable facts. Call at the top of a file. */
export const useHarness = (o: HarnessOptions = {}): Harness => {
  const h = {} as Harness;
  beforeAll(async () => {
    h.database = await createTestDatabase();
    const env = testEnv(h.database.appUrl, o.env);
    const seeding = createDb({ url: h.database.appUrl, poolSize: 1 });
    await seedReference(seeding);
    await seeding.close();
    h.clock = new TestClock();
    h.world = new World();
    h.sessions = new TestSessions();
    h.storage = new FakeStorage();
    h.partner = new FakePaymentPartner({ clock: h.clock });
    h.sms = new FakeSms(h.clock);
    h.identity = new FakeIdentity(h.clock);
    h.email = new FakeEmail();
    const modules = o.modules ?? [];
    h.ctx = await createContext(env, modules, {
      clock: h.clock, storage: h.storage, ...(o.logger ? { logger: o.logger } : {}), fakes: { payment: h.partner, sms: h.sms, identity: h.identity, email: h.email, ...o.fakes }, backoffScale: 0.0001, ...(o.heartbeatMs ? { heartbeatMs: o.heartbeatMs } : {}),
    });
    h.make = createFactories(h.ctx.db);
    if (o.bindWorld !== false) { h.world.bind(h.ctx, modules.flatMap((m) => BINDS[m.name] ?? [])); if (!o.realSessions) h.ctx.bindPort('sessions', h.sessions); }
    if (o.workers) { await h.ctx.queues.startWorkers(); h.ctx.events.start(); }
    if (o.http) {
      h.app = await buildApp(h.ctx, modules);
      h.baseUrl = await h.app.listen({ host: '127.0.0.1', port: 0 });
    }
  });
  afterAll(async () => {
    await h.app?.close();
    await h.ctx?.close();
    await h.database?.drop();
  });
  return h;
};

export const until = async (check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  const giveUp = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > giveUp) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
};

import { afterAll, beforeAll } from 'vitest';
import type { Adapters } from '../../src/adapters/index.js';
import { buildApp } from '../../src/app.js';
import { createContext, type AppContext, type KribbModule } from '../../src/context.js';
import { FakePaymentPartner } from '../../src/adapters/payment-partner/fake.js';
import { seedReference } from '../../src/platform/db/seed.js';
import { createDb } from '../../src/platform/db/index.js';
import type { App } from '../../src/platform/http/app.js';
import { FakeStorage } from '../../src/platform/storage/fake.js';
import { TestClock } from '../clock.js';
import { createFactories, type Factories } from '../factories/index.js';
import { World } from '../fakes/ports.js';
import { TestSessions } from '../fakes/sessions.js';
import { createTestDatabase, testEnv, type TestDatabase } from './env.js';

export interface Harness {
  ctx: AppContext; app: App; clock: TestClock; world: World; sessions: TestSessions; make: Factories; storage: FakeStorage; partner: FakePaymentPartner;
  database: TestDatabase; baseUrl: string;
}
export interface HarnessOptions {
  modules?: KribbModule[]; http?: boolean; workers?: boolean; fakes?: Partial<Adapters>;
  /** Off for a test that binds the module's real ports itself. */
  bindWorld?: boolean; heartbeatMs?: number;
}

/** The whole application on its own database, with a test clock and controllable facts. Call at the top of a file. */
export const useHarness = (o: HarnessOptions = {}): Harness => {
  const h = {} as Harness;
  beforeAll(async () => {
    h.database = await createTestDatabase();
    const env = testEnv(h.database.appUrl);
    const seeding = createDb({ url: h.database.appUrl, poolSize: 1 });
    await seedReference(seeding);
    await seeding.close();
    h.clock = new TestClock();
    h.world = new World();
    h.sessions = new TestSessions();
    h.storage = new FakeStorage();
    h.partner = new FakePaymentPartner({ clock: h.clock });
    const modules = o.modules ?? [];
    h.ctx = await createContext(env, modules, {
      clock: h.clock, storage: h.storage, fakes: { payment: h.partner, ...o.fakes }, backoffScale: 0.0001, ...(o.heartbeatMs ? { heartbeatMs: o.heartbeatMs } : {}),
    });
    h.make = createFactories(h.ctx.db);
    if (o.bindWorld !== false) { h.world.bind(h.ctx); h.ctx.bindPort('sessions', h.sessions); }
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

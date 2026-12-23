import { createAdapters, type AdapterRegistry, type Adapters } from './adapters/index.js';
import { createDefaultPorts, createPortRegistry } from './contracts/defaults.js';
import type { ObjectStorage } from './contracts/adapters.js';
import type { OpenPolicies, OpenPolicy, Ports } from './contracts/index.js';
import { createTransitionDeal, type TransitionDeal } from './domain/deal/transition-deal.js';
import { assertLaunchGates, createOpenPolicies } from './open-policies/index.js';
import { createAuthorize, type Authorize } from './policies/can.js';
import { createAudit, type Audit } from './platform/audit/index.js';
import { createConfig, type Config } from './platform/config/index.js';
import type { Env } from './platform/config/env.js';
import { createCrypto, kmsKeyWrapper, localKeyWrapper, type Crypto } from './platform/crypto/index.js';
import { createDb, type Db } from './platform/db/index.js';
import { createEmit, createEventBus, type Emit, type EventBus } from './platform/events/index.js';
import type { App } from './platform/http/app.js';
import { createRateLimiter, type RateLimiter } from './platform/http/rate-limit.js';
import { createIdempotency, type Idempotency } from './platform/idempotency/index.js';
import { createLogger, type Logger } from './platform/logger/index.js';
import { createQueueHub, type QueueHub } from './platform/queue/index.js';
import { createRedis, type Redis } from './platform/redis/index.js';
import { createSseHub, type SseHub } from './platform/sse/index.js';
import { FakeStorage } from './platform/storage/fake.js';
import { createS3Storage } from './platform/storage/index.js';
import { createSystemWindows, type SystemState, type SystemWindows } from './platform/system-windows.js';
import { createTelemetry, type Telemetry } from './platform/telemetry/index.js';
import { systemClock, type Clock } from './platform/time/index.js';
import { createUploads, type UploadService } from './platform/uploads/index.js';

/** Everything a module is given. Modules reach each other only through `ports` and events. */
export interface AppContext {
  env: Env; clock: Clock; logger: Logger; telemetry: Telemetry; db: Db; redis: Redis; config: Config; crypto: Crypto;
  audit: Audit; emit: Emit; events: EventBus; queues: QueueHub; idempotency: Idempotency; rateLimit: RateLimiter; sse: SseHub;
  storage: ObjectStorage; uploads: UploadService; windows: SystemWindows;
  /** Maintenance, read-only and so on; cached for a few seconds. */
  systemState(): Promise<SystemState>;
  adapters: Adapters; adapterRegistry: AdapterRegistry;
  ports: Ports; bindPort<K extends keyof Ports>(name: K, implementation: Ports[K]): void; unboundPorts(): (keyof Ports)[];
  openPolicies: OpenPolicies; assertLaunchGates(): OpenPolicy['questionRef'][];
  authorize: Authorize; transitionDeal: TransitionDeal;
  close(): Promise<void>;
}

/** What each of prompts 01 to 12 exports. Add it to src/modules/index.ts. */
export interface KribbModule {
  name: string;
  /** Real provider adapters this module owns. */
  adapters?(d: { env: Env; clock: Clock; storage: ObjectStorage }): Partial<Adapters>;
  /** Bind ports, subscribe to events, add jobs, register upload purposes. Runs in both processes. */
  register(ctx: AppContext): void | Promise<void>;
  /** Worker process only, before any job runs. A failure is logged and doesn't stop the worker. */
  startWorker?(ctx: AppContext): Promise<void>;
  /** API process only. */
  routes?(app: App, ctx: AppContext): void | Promise<void>;
}

export interface ContextOverrides {
  clock?: Clock; logger?: Logger; storage?: ObjectStorage; fakes?: Partial<Adapters>;
  backoffScale?: number; heartbeatMs?: number; defaultMetrics?: boolean;
}

const SYSTEM_STATE_MS = 3_000;

export const createContext = async (env: Env, modules: readonly KribbModule[], o: ContextOverrides = {}): Promise<AppContext> => {
  const production = env.APP_ENV === 'production';
  const clock = o.clock ?? systemClock;
  const logger = o.logger ?? createLogger(env.LOG_LEVEL);
  const telemetry = createTelemetry({ sentryDsn: env.SENTRY_DSN, environment: env.APP_ENV, defaults: o.defaultMetrics ?? false });
  const db = createDb({ url: env.DATABASE_URL, replicaUrl: env.DATABASE_REPLICA_URL, poolSize: env.DATABASE_POOL_SIZE });
  const redis = createRedis(env.REDIS_URL);
  redis.on('error', (e) => logger.error('redis error', { error_name: e.name }));
  const wrapper = env.PHONE_ENCRYPTION_KEY_ID && !env.LOCAL_MASTER_KEY
    ? kmsKeyWrapper(env.PHONE_ENCRYPTION_KEY_ID, env.AWS_REGION)
    : localKeyWrapper(Buffer.from(env.LOCAL_MASTER_KEY!, 'base64'), env.PHONE_ENCRYPTION_KEY_ID ?? 'local');
  const crypto = createCrypto(wrapper, env.LOOKUP_HMAC_KEY);
  const config = createConfig(db);
  const windows = createSystemWindows(db, clock);
  const audit = createAudit(clock);
  const emit = createEmit(clock);
  const channel = `${env.REDIS_PREFIX}:events`;
  const queues = createQueueHub({ redis, redisUrl: env.REDIS_URL, prefix: env.REDIS_PREFIX, logger, telemetry, ...(o.backoffScale !== undefined ? { backoffScale: o.backoffScale, orderPollMs: 20 } : {}) });
  const events = createEventBus({ db, redis, queues, clock, logger, telemetry, channel });
  const storage = o.storage ?? (env.STORAGE_PRIVATE_BUCKET && env.STORAGE_PUBLIC_BUCKET
    ? createS3Storage({ region: env.AWS_REGION, publicBucket: env.STORAGE_PUBLIC_BUCKET, privateBucket: env.STORAGE_PRIVATE_BUCKET, endpoint: env.STORAGE_ENDPOINT })
    : new FakeStorage());
  const real = Object.assign({}, ...modules.map((m) => m.adapters?.({ env, clock, storage }) ?? {})) as Partial<Adapters>;
  const adapterRegistry = createAdapters({ env, clock, storage, telemetry, real, ...(o.fakes ? { fakes: o.fakes } : {}) });
  const uploads = createUploads({ db, clock, storage, scanner: adapterRegistry.adapters.scanner, emit });
  const registry = createPortRegistry(createDefaultPorts({ db, crypto, config, clock, logger, production }));
  const sse = createSseHub({ db, redisUrl: env.REDIS_URL, channel, ports: registry.ports, clock, logger, ...(o.heartbeatMs ? { heartbeatMs: o.heartbeatMs } : {}) });
  const openPolicies = createOpenPolicies({ config, clock, partnerMode: env.PAYMENT_PARTNER_MODE });

  let cached: { at: number; state: Promise<SystemState> } | null = null;
  const systemState = () => {
    if (!cached || performance.now() - cached.at > SYSTEM_STATE_MS) {
      const state = windows.current();
      cached = { at: performance.now(), state };
      state.catch(() => { cached = null; });
    }
    return cached.state;
  };

  const ctx: AppContext = {
    env, clock, logger, telemetry, db, redis, config, crypto, audit, emit, events, queues, storage, uploads, windows, systemState, sse, openPolicies,
    idempotency: createIdempotency(db, clock), rateLimit: createRateLimiter({ redis, prefix: env.REDIS_PREFIX, logger }),
    adapters: adapterRegistry.adapters, adapterRegistry,
    ports: registry.ports, bindPort: registry.bind, unboundPorts: registry.unbound,
    assertLaunchGates: () => assertLaunchGates(openPolicies),
    authorize: createAuthorize({ db, audit, telemetry }),
    transitionDeal: createTransitionDeal({ ports: registry.ports, config, clock, windows, audit, emit, telemetry }),
    async close() {
      await sse.close();
      await events.stop();
      await queues.close();
      redis.disconnect();
      await db.close();
    },
  };

  try {
    await config.refresh();
    registerPlatformJobs(ctx, () => { cached = null; });
    for (const m of modules) await m.register(ctx);
    if (production) assertReadyForProduction(ctx);
  } catch (e) {
    await ctx.close();
    throw e;
  }
  return ctx;
};

/** Refuses to run production on stand-ins. */
export const assertReadyForProduction = (ctx: Pick<AppContext, 'unboundPorts' | 'adapterRegistry'>): void => {
  const missing = [...ctx.unboundPorts().map((p) => `port ${p}`), ...ctx.adapterRegistry.fakes().map((a) => `adapter ${a}`)];
  if (missing.length > 0) throw new Error(`not ready for production, still on defaults: ${missing.join(', ')}`);
};

const registerPlatformJobs = (ctx: AppContext, forgetSystemState: () => void): void => {
  const { events, queues } = ctx;
  events.on('upload.received', { consumer: 'uploads.process', queue: 'media' }, (e) => ctx.uploads.process(e.payload.media_id));

  // R28. Runs on every window change and once a minute, in case a message is lost.
  const syncMoneyQueue = async () => {
    forgetSystemState();
    const { status } = await ctx.windows.current();
    await queues.setMoneyPaused(status === 'payments_paused' || status === 'maintenance');
  };
  events.on('system.window_opened', { consumer: 'system.money_queue_on_open', queue: 'scheduled' }, syncMoneyQueue);
  events.on('system.window_closed', { consumer: 'system.money_queue_on_close', queue: 'scheduled' }, syncMoneyQueue);
  queues.schedule('system.sync_money_queue', '* * * * *', syncMoneyQueue);
  queues.schedule('idempotency.purge', '17 3 * * *', async () => { await ctx.idempotency.purge(); });
};

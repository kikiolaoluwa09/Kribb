import { DelayedError, Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import { errorFields, type Logger } from '../logger/index.js';
import { createRedis, type Redis } from '../redis/index.js';
import type { Telemetry } from '../telemetry/index.js';

const MIN = 60_000;
/** 11.4. `ordered` queues run one job at a time per deal, in the order they were added. */
export const QUEUES = {
  webhooks: { concurrency: 10, tries: 10, backoff: [1_000, 5_000, 15_000, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 30 * MIN, 60 * MIN], ordered: true },
  money: { concurrency: 4, tries: 8, backoff: [MIN, 5 * MIN, 15 * MIN, 60 * MIN, 120 * MIN, 240 * MIN, 360 * MIN], ordered: true },
  notifications: { concurrency: 20, tries: 5, backoff: [5_000, 30_000, 2 * MIN, 10 * MIN], ordered: false },
  media: { concurrency: 4, tries: 3, backoff: [10_000, MIN], ordered: false },
  verifications: { concurrency: 4, tries: 5, backoff: [10_000, MIN, 5 * MIN, 15 * MIN], ordered: false },
  scheduled: { concurrency: 2, tries: 3, backoff: [10_000, MIN], ordered: false },
  exports: { concurrency: 1, tries: 3, backoff: [MIN, 10 * MIN], ordered: false },
} as const satisfies Record<string, { concurrency: number; tries: number; backoff: number[]; ordered: boolean }>;
export type QueueName = keyof typeof QUEUES;
export const QUEUE_NAMES = Object.keys(QUEUES) as QueueName[];
const DEAD = 'dead-letter';

export interface JobRequest { name: string; data: unknown; jobId?: string; dealId?: string | null; delayMs?: number }
export interface RunningJob { id: string; name: string; data: unknown; attempt: number }
export type JobHandler = (job: RunningJob) => Promise<void>;
export interface DeadLetter { queue: QueueName; name: string; job_id: string; data: unknown; error: string; attempts: number }

export interface QueueHub {
  /** Not transactional. From a transaction, emit an event and subscribe to it. */
  enqueue(queue: QueueName, job: JobRequest): Promise<void>;
  handle(queue: QueueName, name: string, handler: JobHandler): void;
  /** `cron` is in Lagos time. */
  schedule(name: string, cron: string, handler: () => Promise<void>): void;
  startWorkers(): Promise<void>;
  /** R28: the money queue stops in payments_paused and maintenance, and picks up in order afterwards. */
  setMoneyPaused(paused: boolean): Promise<void>;
  isMoneyPaused(): Promise<boolean>;
  deadLetters(): Promise<DeadLetter[]>;
  close(): Promise<void>;
}
/** Throw this for a job that can never succeed: it goes straight to the dead-letter queue. */
export { UnrecoverableError };

interface Envelope { deal_id: string | null; data: unknown }

export const createQueueHub = (d: {
  redis: Redis; redisUrl: string; prefix: string; logger: Logger; telemetry: Telemetry;
  /** Tests shorten the waits. */
  backoffScale?: number; orderPollMs?: number;
}): QueueHub => {
  const handlers = new Map<string, JobHandler>();
  const schedules: { name: string; cron: string }[] = [];
  const workers: Worker[] = [];
  const connections: Redis[] = [];
  const queues = new Map<string, Queue>();
  const queue = (name: string): Queue => {
    let found = queues.get(name);
    if (!found) queues.set(name, (found = new Queue(name, { connection: d.redis, prefix: d.prefix })));
    return found;
  };
  const orderKey = (q: string, deal: string) => `${d.prefix}:order:${q}:${deal}`;

  /** The deal's oldest unfinished job goes first. Entries whose job has gone are dropped so they can't block the rest. */
  const isFirst = async (name: QueueName, deal: string, jobId: string): Promise<boolean> => {
    for (;;) {
      const [head] = await d.redis.zrange(orderKey(name, deal), 0, 0);
      if (!head || head === jobId) return true;
      const state = await queue(name).getJobState(head);
      if (state !== 'unknown' && state !== 'completed' && state !== 'failed') return false;
      if (state === 'unknown') {
        // It may be between ZADD and add(). Look again shortly before giving up on it.
        await new Promise((r) => setTimeout(r, 1_000));
        if ((await queue(name).getJobState(head)) !== 'unknown') continue;
      }
      await d.redis.zrem(orderKey(name, deal), head);
    }
  };
  const leaveLine = async (name: QueueName, job: Job<Envelope>) => {
    if (QUEUES[name].ordered && job.data.deal_id) await d.redis.zrem(orderKey(name, job.data.deal_id), job.id!);
  };

  const onFailed = async (name: QueueName, job: Job<Envelope> | undefined, err: Error) => {
    if (!job) return;
    d.logger.warn('job failed', { queue: name, job: job.name, job_id: job.id ?? null, attempt: job.attemptsMade, ...errorFields(err) });
    d.telemetry.jobs.inc({ queue: name, result: 'failed' });
    if (job.attemptsMade < QUEUES[name].tries && !(err instanceof UnrecoverableError)) return;
    const letter: DeadLetter = { queue: name, name: job.name, job_id: job.id!, data: job.data.data, error: err.name, attempts: job.attemptsMade };
    await queue(DEAD).add(job.name, letter, { jobId: `dead-${name}-${job.id}` });
    d.telemetry.deadLetters.inc({ queue: name });
    d.telemetry.captureError(err, { queue: name, job: job.name });
    if (name === 'money') {
      d.telemetry.financeAlerts.inc({ reason: 'money_job_failed' });
      d.logger.error('finance alert: a money job ran out of tries', { queue: name, job: job.name, job_id: job.id ?? null, deal_id: job.data.deal_id });
    }
    await leaveLine(name, job);
  };

  const startWorker = (name: QueueName) => {
    const connection = createRedis(d.redisUrl);
    connections.push(connection);
    const spec = QUEUES[name];
    const worker = new Worker<Envelope>(name, async (job, token) => {
      const { deal_id: deal, data } = job.data;
      if (spec.ordered && deal && !(await isFirst(name, deal, job.id!))) {
        await job.moveToDelayed(Date.now() + (d.orderPollMs ?? 500), token); // eslint-disable-line no-restricted-properties -- queue time, not business time
        throw new DelayedError();
      }
      const handler = handlers.get(`${name}/${job.name}`);
      if (!handler) throw new UnrecoverableError(`no handler for ${name}/${job.name}`);
      await handler({ id: job.id!, name: job.name, data, attempt: job.attemptsMade + 1 });
      await leaveLine(name, job);
    }, {
      connection, prefix: d.prefix, concurrency: spec.concurrency,
      settings: { backoffStrategy: (made: number) => (spec.backoff[Math.min(made, spec.backoff.length) - 1] ?? MIN) * (d.backoffScale ?? 1) },
    });
    worker.on('completed', () => d.telemetry.jobs.inc({ queue: name, result: 'completed' }));
    worker.on('failed', (job, err) => { onFailed(name, job, err).catch((e: unknown) => d.logger.error('dead-letter write failed', errorFields(e))); });
    worker.on('error', (e) => d.logger.error('worker error', { queue: name, ...errorFields(e) }));
    workers.push(worker);
    return worker.waitUntilReady();
  };

  return {
    async enqueue(name, job) {
      const jobId = job.jobId ?? crypto.randomUUID();
      const deal = job.dealId ?? null;
      if (QUEUES[name].ordered && deal) {
        const seq = await d.redis.incr(`${d.prefix}:order:seq`);
        await d.redis.zadd(orderKey(name, deal), 'NX', seq, jobId);
      }
      await queue(name).add(job.name, { deal_id: deal, data: job.data } satisfies Envelope, {
        jobId, attempts: QUEUES[name].tries, backoff: { type: 'custom' }, ...(job.delayMs ? { delay: job.delayMs } : {}),
        removeOnComplete: { age: 86_400, count: 10_000 }, removeOnFail: { age: 30 * 86_400 },
      });
    },
    handle(name, job, handler) {
      const key = `${name}/${job}`;
      if (handlers.has(key)) throw new Error(`${key} already has a handler`);
      handlers.set(key, handler);
    },
    schedule(name, cron, handler) {
      this.handle('scheduled', name, handler);
      schedules.push({ name, cron });
    },
    async startWorkers() {
      for (const s of schedules) {
        await queue('scheduled').upsertJobScheduler(s.name, { pattern: s.cron, tz: 'Africa/Lagos' }, {
          name: s.name, data: { deal_id: null, data: null } satisfies Envelope,
          opts: { attempts: QUEUES.scheduled.tries, backoff: { type: 'custom' }, removeOnComplete: { count: 100 }, removeOnFail: { count: 1000 } },
        });
      }
      await Promise.all(QUEUE_NAMES.map(startWorker));
    },
    async setMoneyPaused(paused) { await (paused ? queue('money').pause() : queue('money').resume()); },
    isMoneyPaused: () => queue('money').isPaused(),
    async deadLetters() { return (await queue(DEAD).getJobs(['waiting'])).map((j) => j.data as DeadLetter); },
    async close() {
      await Promise.all(workers.map((w) => w.close()));
      await Promise.all([...queues.values()].map((x) => x.close()));
      for (const c of connections) c.disconnect();
    },
  };
};

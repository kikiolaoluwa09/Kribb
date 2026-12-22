import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { DomainEvent } from '../../src/contracts/events.js';
import type { KribbModule } from '../../src/context.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { UnrecoverableError, type RunningJob } from '../../src/platform/queue/index.js';
import { until, useHarness } from '../helpers/harness.js';

const ran: string[] = [];
const failures = new Map<string, number>();
const active = new Map<string, number>();
let overlapped = false;
const received: DomainEvent[] = [];

const probe: KribbModule = {
  name: 'probe',
  register(ctx) {
    const handler = (queue: string) => async (job: RunningJob) => {
      const { deal, n } = job.data as { deal: string; n: number };
      active.set(deal, (active.get(deal) ?? 0) + 1);
      overlapped ||= active.get(deal)! > 1;
      await new Promise((r) => setTimeout(r, 5));
      active.set(deal, active.get(deal)! - 1);
      const left = failures.get(`${deal}/${n}`) ?? 0;
      if (left > 0) { failures.set(`${deal}/${n}`, left - 1); throw new Error('try again'); }
      ran.push(`${queue}/${deal}/${n}`);
    };
    for (const queue of ['webhooks', 'money'] as const) ctx.queues.handle(queue, 'probe', handler(queue));
    ctx.queues.handle('exports', 'hopeless', async () => { throw new UnrecoverableError('never'); });
    ctx.events.on('user.role_added', { consumer: 'probe.role_added', queue: 'notifications' }, async (e) => { received.push(e); });
  },
};
const h = useHarness({ modules: [probe], workers: true, bindWorld: false });
const add = (queue: 'webhooks' | 'money', deal: string, n: number) => h.ctx.queues.enqueue(queue, { name: 'probe', data: { deal, n }, dealId: deal });
const order = (queue: string, deal: string) => ran.filter((r) => r.startsWith(`${queue}/${deal}/`)).map((r) => Number(r.split('/')[2]));

describe('queues (11.4)', () => {
  it('runs one deal’s webhooks in order and one at a time, even when one needs retries', async () => {
    failures.set('A/1', 3);
    for (let n = 1; n <= 5; n++) { await add('webhooks', 'A', n); await add('webhooks', 'B', n); }
    await until(() => order('webhooks', 'A').length === 5 && order('webhooks', 'B').length === 5);
    expect(order('webhooks', 'A')).toEqual([1, 2, 3, 4, 5]);
    expect(order('webhooks', 'B')).toEqual([1, 2, 3, 4, 5]);
    expect(overlapped).toBe(false);
  });
  it('[R28] pauses money jobs in a payments pause and resumes them in order', async () => {
    const windowId = newId();
    const emit = (type: 'system.window_opened' | 'system.window_closed') => h.ctx.db.tx((tx) => h.ctx.emit(tx, {
      type, aggregate: 'system', aggregateId: windowId, payload: { window_id: windowId, status: 'payments_paused', ...(type === 'system.window_opened' ? { planned_until: null } : {}) } as never,
    }));
    await h.ctx.db.primary.insert(schema.systemWindows).values({ id: windowId, status: 'payments_paused', startsAt: new Date(h.clock.now().getTime() - 1000), reason: 'test' });
    await emit('system.window_opened');
    await until(() => h.ctx.queues.isMoneyPaused());
    for (let n = 1; n <= 4; n++) await add('money', 'C', n);
    await new Promise((r) => setTimeout(r, 300));
    expect(order('money', 'C')).toEqual([]);
    await h.ctx.db.primary.update(schema.systemWindows).set({ endedAt: h.clock.now() }).where(eq(schema.systemWindows.id, windowId));
    await emit('system.window_closed');
    await until(() => order('money', 'C').length === 4);
    expect(order('money', 'C')).toEqual([1, 2, 3, 4]);
  });
  it('moves a money job that ran out of tries to the dead-letter queue, raises a finance alert and lets the next one run', async () => {
    failures.set('D/1', 100);
    await add('money', 'D', 1);
    await add('money', 'D', 2);
    await until(() => order('money', 'D').length === 1);
    expect(order('money', 'D')).toEqual([2]);
    expect(100 - failures.get('D/1')!).toBe(8);
    expect(await h.ctx.queues.deadLetters()).toEqual([expect.objectContaining({ queue: 'money', name: 'probe', data: { deal: 'D', n: 1 }, attempts: 8 })]);
    expect((await h.ctx.telemetry.financeAlerts.get()).values).toEqual([expect.objectContaining({ value: 1 })]);
  });
  it('sends a hopeless or unknown job straight to the dead-letter queue', async () => {
    await h.ctx.queues.enqueue('exports', { name: 'hopeless', data: null });
    await h.ctx.queues.enqueue('exports', { name: 'nobody-handles-this', data: null });
    await until(async () => (await h.ctx.queues.deadLetters()).filter((l) => l.queue === 'exports').length === 2);
  });
});

describe('outbox', () => {
  const emit = (fail = false) => {
    const userId = newId();
    return h.ctx.db.tx(async (tx) => {
      await h.ctx.emit(tx, { type: 'user.role_added', aggregate: 'user', aggregateId: userId, payload: { user_id: userId, role: 'agent' } });
      if (fail) throw new Error('rollback');
    }).then(() => userId, () => userId);
  };
  it('delivers committed events once to each consumer, and nothing from a rolled-back transaction', async () => {
    const lost = await emit(true);
    const kept = await emit();
    await until(() => received.some((e) => e.aggregateId === kept));
    await new Promise((r) => setTimeout(r, 300));
    expect(received.filter((e) => e.aggregateId === kept)).toHaveLength(1);
    expect(received.some((e) => e.aggregateId === lost)).toBe(false);
    expect(await h.ctx.db.primary.select().from(schema.domainEvents).where(eq(schema.domainEvents.aggregateId, lost))).toEqual([]);
  });
  it('sending the same event twice still runs the consumer once', async () => {
    const id = await emit();
    await until(() => received.some((e) => e.aggregateId === id));
    await h.ctx.db.primary.update(schema.domainEvents).set({ dispatchedAt: null }).where(eq(schema.domainEvents.aggregateId, id)); // as if the process died before marking it
    await until(async () => (await h.ctx.db.primary.select().from(schema.domainEvents).where(eq(schema.domainEvents.aggregateId, id)))[0]!.dispatchedAt !== null);
    await new Promise((r) => setTimeout(r, 300));
    expect(received.filter((e) => e.aggregateId === id)).toHaveLength(1);
  });
  it('refuses a payload with fields the event doesn’t have', async () => {
    await expect(h.ctx.db.tx((tx) => h.ctx.emit(tx, { type: 'user.role_added', aggregate: 'user', aggregateId: newId(), payload: { user_id: newId(), role: 'agent', phone: 'x' } as never }))).rejects.toThrow();
  });
});

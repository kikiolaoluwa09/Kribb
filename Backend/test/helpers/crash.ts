import { onTestFinished } from 'vitest';
import type { Tx } from '../../src/contracts/index.js';
import type { Harness } from './harness.js';

export class Crash extends Error { override name = 'Crash'; }
const MOVING = ['createCollection', 'release', 'payout', 'refund', 'takeBack'] as const;
/** Stops the process right after its nth commit or its nth call that moved money. */
export const crashMachine = (h: Harness) => {
  let [steps, at] = [0, 0];
  const step = () => { if (++steps === at) throw new Crash(); };
  const db = h.ctx.db as { tx: typeof h.ctx.db.tx };
  const tx = db.tx;
  db.tx = async <T>(work: (t: Tx) => Promise<T>) => { const r = await tx.call(h.ctx.db, work); step(); return r as T; };
  for (const name of MOVING) {
    const call = h.partner[name].bind(h.partner) as (...a: unknown[]) => Promise<unknown>;
    Object.assign(h.partner, { [name]: async (...a: unknown[]) => { const r = await call(...a); step(); return r; } });
  }
  onTestFinished(() => { db.tx = tx; for (const name of MOVING) Reflect.deleteProperty(h.partner, name); });
  return { arm: (n: number) => { [steps, at] = [0, n]; }, count: () => steps, fired: () => at > 0 && steps >= at };
};

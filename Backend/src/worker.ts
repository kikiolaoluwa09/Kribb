import { createContext } from './context.js';
import { modules } from './modules/index.js';
import { loadEnv } from './platform/config/env.js';
import { onShutdown, serveMetrics, watchConfig } from './platform/process.js';

const env = loadEnv(process.env);
const ctx = await createContext(env, modules, { defaultMetrics: true });
const { status } = await ctx.windows.current();
await ctx.queues.setMoneyPaused(status === 'payments_paused' || status === 'maintenance');
await ctx.queues.startWorkers();
ctx.events.start();
const stopWatching = await watchConfig(ctx);
const metrics = serveMetrics(ctx);
ctx.logger.info('worker started', { process: 'worker', count: ctx.unboundPorts().length });
onShutdown(ctx, async () => {
  stopWatching();
  metrics.close();
  await ctx.close();
});

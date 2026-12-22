import { buildApp } from './app.js';
import { createContext } from './context.js';
import { modules } from './modules/index.js';
import { loadEnv } from './platform/config/env.js';
import { onShutdown, serveMetrics, watchConfig } from './platform/process.js';

const env = loadEnv(process.env);
const ctx = await createContext(env, modules, { defaultMetrics: true });
const app = await buildApp(ctx, modules);
const stopWatching = await watchConfig(ctx);
const metrics = serveMetrics(ctx);
await app.listen({ host: '0.0.0.0', port: env.PORT });
ctx.logger.info('api started', { process: 'api', count: ctx.unboundPorts().length });
onShutdown(ctx, async () => {
  await app.close();
  stopWatching();
  metrics.close();
  await ctx.close();
});

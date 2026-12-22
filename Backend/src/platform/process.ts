import { createServer } from 'node:http';
import type { AppContext } from '../context.js';
import { errorFields } from './logger/index.js';
import { createRedis } from './redis/index.js';

/** Metrics on their own port, which the load balancer doesn't expose. */
export const serveMetrics = (ctx: AppContext) => createServer((_req, res) => {
  ctx.telemetry.registry.metrics().then(
    (text) => res.writeHead(200, { 'content-type': ctx.telemetry.registry.contentType }).end(text),
    () => res.writeHead(500).end(),
  );
}).listen(ctx.env.METRICS_PORT);

/** `config.changed` must reach every process, not one worker, so it is read straight from the event channel. */
export const watchConfig = async (ctx: AppContext): Promise<() => void> => {
  const sub = createRedis(ctx.env.REDIS_URL);
  await sub.subscribe(`${ctx.env.REDIS_PREFIX}:events`);
  sub.on('message', (_c, text) => {
    if ((JSON.parse(text) as { type: string }).type === 'config.changed') {
      ctx.config.refresh().catch((e: unknown) => ctx.logger.error('config refresh failed', errorFields(e)));
    }
  });
  return () => sub.disconnect();
};

export const onShutdown = (ctx: AppContext, stop: () => Promise<void>): void => {
  let stopping = false;
  const run = (signal: string) => {
    if (stopping) return;
    stopping = true;
    ctx.logger.info('stopping', { reason: signal });
    stop().then(() => process.exit(0), (e: unknown) => { ctx.logger.error('unclean stop', errorFields(e)); process.exit(1); });
  };
  process.on('SIGTERM', run).on('SIGINT', run);
};

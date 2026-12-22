import type { AppContext, KribbModule } from './context.js';
import { createHttpApp, type App } from './platform/http/app.js';
import { registerSystemRoutes } from './platform/http/system-routes.js';

/** The API process: shared conventions, then each module's routes. */
export const buildApp = async (ctx: AppContext, modules: readonly KribbModule[]): Promise<App> => {
  const app = await createHttpApp(ctx);
  registerSystemRoutes(app, ctx);
  for (const m of modules) await m.routes?.(app, ctx);
  app.addHook('preClose', () => ctx.sse.close()); // open streams would otherwise hold the server up
  await ctx.sse.start();
  await app.ready();
  return app;
};

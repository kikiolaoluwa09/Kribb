import createClient, { type Client } from 'openapi-fetch';
import type { components, paths } from './schema.js';

export type { components, paths };
export type ApiError = components['schemas']['Error']['error'];

export interface KribbClientOptions {
  baseUrl: string;
  appVersion: string;
  /** Called for each request, so a refreshed token is picked up. */
  token: () => string | null | Promise<string | null>;
  fetch?: (request: Request) => Promise<Response>;
}

/** An Idempotency-Key is the caller's to make: one per user action, reused on every retry of it. */
export const createKribbClient = (o: KribbClientOptions): Client<paths> => {
  const client = createClient<paths>({ baseUrl: o.baseUrl, ...(o.fetch ? { fetch: o.fetch } : {}) });
  client.use({
    async onRequest({ request }) {
      const token = await o.token();
      if (token) request.headers.set('authorization', `Bearer ${token}`);
      request.headers.set('x-app-version', o.appVersion);
      return request;
    },
  });
  return client;
};

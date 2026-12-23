import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, SessionPort, Tx } from '../../contracts/index.js';
import { fail, invalidField } from '../errors/index.js';
import type { Idempotency, IdempotentRequest, StoredResponse } from '../idempotency/index.js';

export const uuidParam = z.object({ id: z.uuid() });
export type SignedInActor = Extract<Actor, { type: 'user' | 'staff' }>;

export const actorOf = (req: FastifyRequest): SignedInActor => {
  if (!req.session) throw fail('UNAUTHENTICATED');
  return req.session.actor;
};
const header = (req: FastifyRequest, name: string): string | undefined => { const v = req.headers[name]; return Array.isArray(v) ? v[0] : v; };

/** The version in If-Match. Pass it on as expectedVersion, or compare it under the row lock. */
export const requireIfMatch = (req: FastifyRequest): number => {
  const m = /^(?:W\/)?"?(\d{1,9})"?$/.exec(header(req, 'if-match') ?? '');
  if (!m) throw invalidField('If-Match', 'required');
  return Number(m[1]);
};
/** For actions where the header is allowed but not required. */
export const optionalIfMatch = (req: FastifyRequest): number | undefined => (header(req, 'if-match') === undefined ? undefined : requireIfMatch(req));
export const assertVersion = (expected: number, current: number): void => {
  if (expected !== current) throw fail('VERSION_CONFLICT', { current_version: current });
};

export const idempotencyKey = (req: FastifyRequest): string => {
  const key = z.uuid().safeParse(header(req, 'idempotency-key'));
  if (!key.success) throw invalidField('Idempotency-Key', 'required_uuid');
  return key.data.toLowerCase();
};
const describe = (req: FastifyRequest): IdempotentRequest => ({
  key: idempotencyKey(req), actorId: actorOf(req).id, route: `${req.method} ${req.url.split('?')[0]}`, body: req.body ?? null,
});
const send = async (reply: FastifyReply, r: StoredResponse & { replayed: boolean }) => {
  if (r.replayed) reply.header('Idempotency-Replayed', 'true');
  return reply.status(r.status).send(r.body);
};
/** Runs a state-changing handler at most once per key. See Idempotency.run and runWithProvider for which to use. */
export const idempotent = async (store: Idempotency, req: FastifyRequest, reply: FastifyReply, work: (tx: Tx) => Promise<StoredResponse>) =>
  send(reply, await store.run(describe(req), work));
export const idempotentWithProvider = async (store: Idempotency, req: FastifyRequest, reply: FastifyReply, work: () => Promise<StoredResponse>) =>
  send(reply, await store.runWithProvider(describe(req), work));

/** Use as a preHandler on sensitive routes. */
export const requireStepUp = (sessions: SessionPort) => async (req: FastifyRequest): Promise<void> => {
  const token = header(req, 'x-step-up-token');
  if (!token || !(await sessions.verifyStepUp(token, actorOf(req)))) throw fail('STEP_UP_REQUIRED');
};

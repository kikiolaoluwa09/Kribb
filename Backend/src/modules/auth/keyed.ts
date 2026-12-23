import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { AppError, fail, type ErrorCode } from '../../platform/errors/index.js';
import { idempotencyKey } from '../../platform/http/request.js';
import type { StoredResponse } from '../../platform/idempotency/index.js';

/** Callers without an account share this owner. The key itself is a random UUID and the body must match too. */
const NOBODY: Uuid = '00000000-0000-7000-8000-000000000002';
export interface Answer { status: number; body: unknown }
/** Return an AppError to refuse and keep what was written, such as a counted wrong try. Throw one to undo everything. */
export type Work = Answer | AppError;
export interface KeyedOptions {
  owner?: Uuid;
  /** Seals the stored answer. Use wherever it carries a token. */
  secret?: boolean;
}
interface Refused { refused: { code: ErrorCode; details: Record<string, unknown> } }
interface Sealed { sealed: string }

/**
 * Idempotency for sign-in routes. The shared helpers store the answer as it is and a plain hash of the body. Here answers
 * carry tokens and bodies carry phone numbers, codes and passwords, so the answer is encrypted and the body is keyed first.
 */
export const createKeyed = (ctx: AppContext) => {
  const PURPOSE = 'idempotent-answer';
  const store = async (w: Work, o: KeyedOptions): Promise<StoredResponse> => {
    if (w instanceof AppError) return { status: w.httpStatus, body: { refused: { code: w.code, details: w.details } } satisfies Refused };
    if (!o.secret) return w;
    return { status: w.status, body: { sealed: (await ctx.crypto.encrypt(JSON.stringify(w.body), PURPOSE)).toString('base64') } satisfies Sealed };
  };
  const answer = async (reply: FastifyReply, o: KeyedOptions, r: StoredResponse & { replayed: boolean }) => {
    if (r.replayed) reply.header('Idempotency-Replayed', 'true');
    const refused = (r.body as Partial<Refused> | null)?.refused;
    if (refused) throw fail(refused.code, refused.details);
    const body: unknown = o.secret ? JSON.parse(await ctx.crypto.decrypt(Buffer.from((r.body as Sealed).sealed, 'base64'), PURPOSE)) : r.body;
    return reply.status(r.status).send(body);
  };
  const describe = (req: FastifyRequest, o: KeyedOptions) => ({
    key: idempotencyKey(req), actorId: o.owner ?? NOBODY, route: `${req.method} ${req.url.split('?')[0]}`,
    body: ctx.crypto.hmac('idempotent-body', JSON.stringify(req.body ?? null)).toString('hex'),
  });
  return {
    /** The normal choice: the work and its answer commit together. */
    run: async (req: FastifyRequest, reply: FastifyReply, o: KeyedOptions, work: (tx: Tx) => Promise<Work>) =>
      answer(reply, o, await ctx.idempotency.run(describe(req, o), async (tx) => store(await work(tx), o))),
    /** For work that calls a provider between two transactions. */
    withProvider: async (req: FastifyRequest, reply: FastifyReply, o: KeyedOptions, work: () => Promise<Work>) =>
      answer(reply, o, await ctx.idempotency.runWithProvider(describe(req, o), async () => store(await work(), o))),
  };
};
export type Keyed = ReturnType<typeof createKeyed>;

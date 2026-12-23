import { z } from 'zod';
import { ProviderError } from './guard.js';

/** Failures where the request certainly never reached the provider, so it is safe to send again. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** Posts JSON and checks the answer. Neither side's body is ever put in an error: both can hold numbers, codes or names. */
export const postJson = async <S extends z.ZodType>(provider: string, url: string, body: object, answer: S): Promise<z.output<S>> => {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(9_500) });
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    throw new ProviderError(provider, 'unavailable', !(code && NOT_SENT.has(code)));
  }
  if (res.status === 429) throw new ProviderError(provider, 'unavailable', false);
  if (res.status >= 500) throw new ProviderError(provider, 'unavailable', true);
  if (!res.ok) throw new ProviderError(provider, 'rejected', false);
  const parsed = answer.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ProviderError(provider, 'unavailable', true);
  return parsed.data;
};

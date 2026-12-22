import { pino, type DestinationStream } from 'pino';
import type { Crypto } from '../crypto/index.js';

/** Only these fields are ever written. Anything else is dropped, so a stray body or phone number can't reach the logs. */
const ALLOWED = new Set([
  'request_id', 'user', 'actor_type', 'role', 'method', 'route', 'status', 'duration_ms', 'code', 'queue', 'job', 'job_id', 'attempt',
  'event_id', 'event_type', 'consumer', 'deal_id', 'listing_id', 'payment_id', 'case_id', 'upload_id', 'provider', 'provider_method', 'reason',
  'count', 'error_name', 'error_stack', 'port', 'template', 'config_key', 'process', 'policy',
]);
export type LogFields = Record<string, string | number | boolean | null | undefined>;
export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export const createLogger = (level: string, destination?: DestinationStream): Logger => {
  const base = pino({ level, base: undefined, timestamp: pino.stdTimeFunctions.isoTime, formatters: { level: (label) => ({ level: label }) } }, destination);
  const write = (lvl: 'debug' | 'info' | 'warn' | 'error') => (message: string, fields: LogFields = {}) =>
    base[lvl](Object.fromEntries(Object.entries(fields).filter(([k, v]) => ALLOWED.has(k) && v !== undefined)), message);
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') };
};

/** The stack only. Error messages from Postgres and providers can quote the values that failed. */
export const errorFields = (e: unknown): LogFields =>
  e instanceof Error
    ? { error_name: e.name, error_stack: (e.stack ?? '').split('\n').filter((l) => l.trimStart().startsWith('at ')).slice(0, 12).join('\n') }
    : { error_name: typeof e };

/** Same user, same value, across log lines; not reversible without the key. */
export const pseudonym = (crypto: Pick<Crypto, 'hmac'>, userId: string): string => crypto.hmac('log-user', userId).toString('hex').slice(0, 16);

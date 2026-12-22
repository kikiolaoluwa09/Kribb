import type { Actor, Tx, Uuid } from '../../contracts/index.js';
import { q, schema } from '../db/index.js';
import type { Clock } from '../time/index.js';

const SECRET_KEY = /phone|address|(^|_)pin$|public_pin|location|private_?minimum|account_?(number|token|name|last4)|bank|virtual_?account|token|password|secret|otp|code_hash|email/i;
/** Nigerian numbers, and 10-digit bank account numbers, inside free text. */
const NUMBER_IN_TEXT = /(?<!\d)(?:\+?234|0)[\s-]?[789][01](?:[\s-]?\d){8}(?!\d)|(?<![\d-])\d{10}(?![\d-])/g;

/** Applied to everything audited: values under sensitive keys, and numbers typed into free text. */
export const redact = (value: unknown): unknown => {
  if (typeof value === 'string') return value.replace(NUMBER_IN_TEXT, '[redacted]');
  if (value instanceof Date || value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return '[redacted]';
  if (Array.isArray(value)) return value.map(redact);
  return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, SECRET_KEY.test(k.replace(/[A-Z]/g, (c) => `_${c}`)) && v !== null && v !== undefined && typeof v !== 'boolean' ? '[redacted]' : redact(v)]));
};

export interface AuditEntry {
  actor: Actor; action: string; entity: { type: string; id: Uuid | null };
  before?: unknown; after?: unknown; reason?: string | undefined; evidence?: unknown; ip?: string | undefined;
}
/** Writes in the caller's transaction, so the audit row and the change stand or fall together. */
export type Audit = (tx: Tx, entry: AuditEntry) => Promise<void>;

export const createAudit = (clock: Clock): Audit => async (tx, e) => {
  const { actor } = e;
  await q(tx).insert(schema.auditLog).values({
    actorType: actor.type,
    actorId: actor.type === 'system' ? null : actor.type === 'partner' ? actor.eventId : actor.id,
    action: e.action, entity: e.entity.type, entityId: e.entity.id,
    before: redact(e.before ?? null), after: redact(e.after ?? null),
    reason: e.reason === undefined ? null : (redact(e.reason) as string),
    evidence: actor.type === 'system' ? { job: actor.job, ...(redact(e.evidence ?? {}) as object) } : redact(e.evidence ?? null),
    ip: e.ip ?? null, at: clock.now(),
  });
};

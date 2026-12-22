import { z } from 'zod';
import type { CheckKind } from '../../../contracts/index.js';
import { defineView } from '../../../policies/serializer.js';
import type { CheckRow } from '../verified.js';
import { checkLabel } from '../verified.js';
import { when } from './common.js';

const KINDS = ['phone', 'identity', 'lasrera', 'ownership', 'utility_bill', 'landlord_id', 'payout_name'] as const satisfies readonly CheckKind[];
export const checkKind = z.enum(KINDS);
const status = z.enum(['pending', 'approved', 'failed', 'expired']);

interface CheckModel { id: string; kind: CheckKind; status: z.infer<typeof status>; label: string; checked_at: string | null; expires_at: string | null; reason: string | null; method: string | null }
const model = (c: CheckRow): CheckModel => ({
  id: c.id, kind: c.kind as CheckKind, status: c.status as CheckModel['status'], label: checkLabel(c), checked_at: c.checkedAt?.toISOString() ?? null,
  expires_at: c.expiresAt?.toISOString() ?? null, reason: c.failureReason, method: c.method,
});
/** The owner sees why a check failed. Everyone else sees what passed and when. */
const view = defineView<CheckModel>()({
  owner: ['id', 'kind', 'status', 'label', 'checked_at', 'expires_at', 'reason', 'method'],
  public: ['kind', 'label', 'checked_at', 'expires_at'],
});
export const ownCheck = z.object({ id: z.uuid(), kind: checkKind, status, label: z.string().describe('What was checked and when (R13)'), checked_at: when.nullable(), expires_at: when.nullable(), reason: z.string().nullable(), method: z.string().nullable() }).meta({ id: 'Check' });
export const publicCheck = ownCheck.pick({ kind: true, label: true, checked_at: true, expires_at: true }).meta({ id: 'PublicCheck' });
export const forOwner = (c: CheckRow) => view('owner', model(c));
export const forPublic = (c: CheckRow) => view('public', model(c));

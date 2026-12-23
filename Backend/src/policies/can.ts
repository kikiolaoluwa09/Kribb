import type { Actor, Tx, Uuid } from '../contracts/index.js';
import type { Audit } from '../platform/audit/index.js';
import type { Db } from '../platform/db/index.js';
import { fail, type ErrorCode } from '../platform/errors/index.js';
import type { Telemetry } from '../platform/telemetry/index.js';
import { ALLOWED_WHEN_SUSPENDED, rowOf, type Action } from './matrix.js';
import type { AccessContext, Basis, Cell, Column, Condition, Decision, Resource } from './types.js';

const YES: Decision = { allowed: true };
const no = (code: ErrorCode, details?: Record<string, unknown>): Decision => ({ allowed: false, code, ...(details ? { details } : {}) });

const AGENT_PRODUCT = /^(agent_(plus|pro|premium)|boost_pack_\d+)$/;
const product = (allowed: RegExp) => (_: Uuid, r: Resource): Decision => (r.product && allowed.test(r.product) ? YES : no('ROLE_NOT_ALLOWED'));

const CONDITIONS: Record<Condition, (actorId: Uuid, r: Resource) => Decision> = {
  pass_holder: (_, r) => (r.passHolder === true ? YES : no('NOT_FOUND')), // hidden, not "forbidden"
  in_scope: (_, r) => (r.editField && r.mandate?.editScope.includes(r.editField) ? YES : no('MANDATE_SCOPE')),
  no_agent: (_, r) => (r.mandate === null || r.mandate?.active === false ? YES : no('ROLE_NOT_ALLOWED')),
  assigned: (id, r) => (r.assigneeId === id ? YES : no('ROLE_NOT_ALLOWED')),
  not_maker: (id, r) => (r.makerId !== undefined && r.makerId !== id ? YES : no('ROLE_NOT_ALLOWED')),
  not_decider: (id, r) => (r.deciderId !== undefined && r.deciderId !== id && r.deciderApproverId !== undefined && r.deciderApproverId !== id ? YES : no('ROLE_NOT_ALLOWED')),
  completed_unreviewed: (_, r) => (r.completed === true && r.alreadyReviewed === false ? YES : no('REVIEW_NOT_ALLOWED')),
  not_replied: (_, r) => (r.alreadyReplied === false ? YES : no('REVIEW_NOT_ALLOWED')),
  plan_allows: (_, r) => (r.planAllows?.allowed ? YES : no('PLAN_REQUIRED', { plan: r.planAllows?.cheapestPlan ?? null })),
  renter_product: product(/^renter_priority$/),
  landlord_product: product(/^(landlord_(plus|pro)|boost_pack_\d+)$/),
  agent_product: product(AGENT_PRODUCT),
  agency_product: product(/^(agent_(plus|pro|premium)|seat|boost_pack_\d+)$/),
};

/** An agency owner may act through a member's mandate only while the agency shares work (4.4 rule 6). */
const throughAgency = (id: Uuid, r: Resource): boolean => r.mandate?.agencyOwnerId === id && r.mandate.teamSharing;

const isParty = (actor: Extract<Actor, { type: 'user' }>, column: Column, r: Resource): Decision => {
  const live = (r.participants ?? []).filter((p) => p.accessEndedAt === null);
  if (column === 'agency_owner' && throughAgency(actor.id, r) && live.some((p) => p.role === 'agent' && p.userId === r.mandate!.agentId)) {
    return r.mandate!.active || r.agentHostedInspection === true ? YES : no('NOT_A_PARTY');
  }
  const mine = live.find((p) => p.userId === actor.id);
  if (!mine) return no('NOT_A_PARTY');
  if (mine.role !== actor.role) return no('ROLE_NOT_ALLOWED');
  if (mine.role !== 'agent') return YES;
  const mandated = r.mandate?.active === true && r.mandate.agentId === actor.id;
  return mandated || r.agentHostedInspection === true ? YES : no('NOT_A_PARTY');
};

const checkBasis = (basis: Basis, actor: Extract<Actor, { type: 'user' | 'staff' }>, column: Column, r: Resource): Decision => {
  switch (basis) {
    case 'Y': return YES;
    case 'Own': return r.ownerId === actor.id ? YES : no('NOT_FOUND');
    case 'Party': return actor.type === 'user' ? isParty(actor, column, r) : no('NOT_A_PARTY');
    case 'Mand': return r.mandate?.active && (r.mandate.agentId === actor.id || (column === 'agency_owner' && throughAgency(actor.id, r))) ? YES : no('MANDATE_SCOPE');
  }
};
const checkCell = (cell: Cell, actor: Extract<Actor, { type: 'user' | 'staff' }>, column: Column, r: Resource): Decision => {
  if (typeof cell === 'string') return checkBasis(cell, actor, column, r);
  const basis = checkBasis(cell.basis, actor, column, r);
  return basis.allowed ? CONDITIONS[cell.when](actor.id, r) : basis;
};

/** The whole permission decision, with no I/O. Staff roles add up: any role that allows is enough. */
export const can = (actor: Actor, action: Action, resource: Resource, context: AccessContext): Decision => {
  if (actor.type !== 'user' && actor.type !== 'staff') return no('ROLE_NOT_ALLOWED'); // jobs and partners don't come through here
  const row = rowOf(action);
  if (context.accountStatus !== 'active') {
    const visible = context.accountStatus === 'suspended' && ALLOWED_WHEN_SUSPENDED.includes(action) && resource.open === true;
    if (!visible) return no('ACCOUNT_SUSPENDED');
  }
  if (actor.type === 'staff' && action.startsWith('case.') && (!resource.relatedStaffIds || resource.relatedStaffIds.includes(actor.id))) {
    return no('ROLE_NOT_ALLOWED', { conflict_of_interest: true });
  }
  const columns: Column[] = actor.type === 'staff' ? actor.roles : actor.role === 'agent' && context.isAgencyOwner ? ['agency_owner', 'agent'] : [actor.role];
  let refusal: Decision | null = null;
  for (const column of columns) {
    const cell = row.cells[column];
    if (!cell) continue;
    const decision = checkCell(cell, actor, column, resource);
    if (decision.allowed) return decision;
    refusal ??= decision;
  }
  return refusal ?? no(columns.map((c) => row.denied?.[c]).find(Boolean) ?? 'ROLE_NOT_ALLOWED');
};

export interface AuthorizeInput { resource?: Resource; context: AccessContext; entity: { type: string; id: Uuid | null }; ip?: string; tx?: Tx }
/** Call before reading any protected field. Throws the right error. */
export type Authorize = (actor: Actor, action: Action, input: AuthorizeInput) => Promise<void>;

export const createAuthorize = (d: { db: Db; audit: Audit; telemetry: Telemetry }): Authorize => async (actor, action, i) => {
  const decision = can(actor, action, i.resource ?? {}, i.context);
  const row = rowOf(action);
  const entry = { actor, entity: i.entity, ...(i.ip ? { ip: i.ip } : {}) };
  if (!decision.allowed) {
    if (row.money || actor.type === 'staff') {
      d.telemetry.deniedActions.inc({ action, code: decision.code });
      // Its own transaction: the caller's is about to roll back.
      await d.db.tx((tx) => d.audit(tx, { ...entry, action: `denied:${action}`, evidence: { code: decision.code } }));
    }
    throw fail(decision.code, decision.details);
  }
  if (row.record && actor.type === 'staff') {
    const write = (tx: Tx) => d.audit(tx, { ...entry, action: `viewed:${action}` });
    await (i.tx ? write(i.tx) : d.db.tx(write));
  }
};

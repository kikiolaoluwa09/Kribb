import type { Actor, Role, StaffRole, Uuid } from '../contracts/index.js';
import type { ErrorCode } from '../platform/errors/index.js';

/** The columns of 4.3, plus the listing reviewer it names in one row. */
export type Column = Role | 'agency_owner' | StaffRole;
export const COLUMNS: readonly Column[] = [
  'renter', 'landlord', 'agent', 'agency_owner', 'case_reviewer', 'case_lead', 'listing_reviewer', 'finance_ops', 'support', 'admin',
];

/** Y allowed; Own own records; Party a live participant in the deal; Mand a listing under their active mandate. */
export type Basis = 'Y' | 'Own' | 'Party' | 'Mand';
export type Condition =
  | 'pass_holder' | 'in_scope' | 'no_agent' | 'assigned' | 'not_maker' | 'not_decider' | 'completed_unreviewed' | 'not_replied'
  | 'plan_allows' | 'renter_product' | 'landlord_product' | 'agent_product' | 'agency_product';
export type Cell = Basis | { basis: Basis; when: Condition };

export interface Row {
  cells: Partial<Record<Column, Cell>>;
  /** `money` denials are audited for everyone; staff denials always are. */
  money?: true;
  /** Opening the record is itself audited when a staff member does it. */
  record?: true;
  /** A more useful code than ROLE_NOT_ALLOWED for a role the row leaves out. */
  denied?: Partial<Record<Column, ErrorCode>>;
  /** Not a row of 4.3: follows from 4.4 or splits a row that mixes two things. */
  derived?: true;
}

/**
 * Facts the caller has loaded about the thing being acted on. A fact left out counts against the actor,
 * so forgetting one denies instead of allowing.
 */
export interface Resource {
  ownerId?: Uuid | null;
  participants?: readonly { userId: Uuid; role: Role; accessEndedAt: Date | null }[];
  mandate?: { agentId: Uuid; active: boolean; editScope: readonly string[]; agencyOwnerId: Uuid | null; teamSharing: boolean } | null;
  /** 4.4: this deal's agent hosted an inspection on it before their mandate ended. */
  agentHostedInspection?: boolean;
  editField?: 'photos' | 'description' | 'features';
  passHolder?: boolean;
  open?: boolean;
  completed?: boolean;
  alreadyReviewed?: boolean;
  alreadyReplied?: boolean;
  planAllows?: { allowed: true } | { allowed: false; cheapestPlan: string };
  product?: string;
  assigneeId?: Uuid | null;
  makerId?: Uuid;
  deciderId?: Uuid;
  /** Whoever gave that decision its second approval; null if nobody did. */
  deciderApproverId?: Uuid | null;
  /** Staff related to a party of the case (4.4). Required for staff case actions; use [] for none. */
  relatedStaffIds?: readonly Uuid[];
}
export interface AccessContext { accountStatus: string; isAgencyOwner?: boolean }
export type Decision = { allowed: true } | { allowed: false; code: ErrorCode; details?: Record<string, unknown> };
export type { Actor };

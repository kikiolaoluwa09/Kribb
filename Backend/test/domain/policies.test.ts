import { describe, expect, it } from 'vitest';
import type { Actor, Role, StaffRole } from '../../src/contracts/index.js';
import { can } from '../../src/policies/can.js';
import { mayShowAddress, mayShowPhone } from '../../src/policies/disclosure.js';
import { ACTIONS, ALLOWED_WHEN_SUSPENDED, rowOf, type Action } from '../../src/policies/matrix.js';
import { defineView } from '../../src/policies/serializer.js';
import { COLUMNS, type AccessContext, type Cell, type Column, type Resource } from '../../src/policies/types.js';

const ME = 'me';
const OTHER = 'someone-else';
const APP: readonly Column[] = ['renter', 'landlord', 'agent', 'agency_owner'];
const roleOf = (c: Column): Role => (c === 'agency_owner' ? 'agent' : (c as Role));
const actorFor = (c: Column): Actor => APP.includes(c) ? { type: 'user', id: ME, role: roleOf(c), sessionId: 's' } : { type: 'staff', id: ME, roles: [c as StaffRole], sessionId: 's' };
const active: AccessContext = { accountStatus: 'active' };
const contextFor = (c: Column): AccessContext => ({ ...active, isAgencyOwner: c === 'agency_owner' });
const mandate = { agentId: ME, active: true, editScope: ['photos'], agencyOwnerId: null, teamSharing: false };

/** Facts under which every rule and condition for this column holds. */
const good = (c: Column): Resource => ({
  ownerId: ME, participants: [{ userId: ME, role: roleOf(c), accessEndedAt: null }], mandate: c === 'landlord' ? null : mandate, editField: 'photos', passHolder: true,
  open: true, completed: true, alreadyReviewed: false, alreadyReplied: false, planAllows: { allowed: true }, assigneeId: ME, makerId: OTHER, deciderId: OTHER, deciderApproverId: null, relatedStaffIds: [],
  product: ({ renter: 'renter_priority', landlord: 'landlord_pro', agent: 'agent_pro', agency_owner: 'seat' } as Partial<Record<Column, string>>)[c] ?? '',
});
const BREAK: Record<string, Partial<Resource>> = {
  Own: { ownerId: OTHER }, Party: { participants: [{ userId: OTHER, role: 'renter', accessEndedAt: null }] }, Mand: { mandate: { ...mandate, active: false } },
  pass_holder: { passHolder: false }, in_scope: { editField: 'description' }, no_agent: { mandate: { ...mandate, agentId: OTHER } }, assigned: { assigneeId: OTHER },
  not_maker: { makerId: ME }, not_decider: { deciderId: ME }, completed_unreviewed: { alreadyReviewed: true }, not_replied: { alreadyReplied: true },
  plan_allows: { planAllows: { allowed: false, cheapestPlan: 'agent_pro' } }, renter_product: { product: 'agent_pro' }, landlord_product: { product: 'seat' },
  agent_product: { product: 'seat' }, agency_product: { product: 'renter_priority' },
};
const reasons = (cell: Cell) => (typeof cell === 'string' ? [cell] : [cell.basis, cell.when]).filter((r) => r !== 'Y');

/** 4.3 typed out again from the spec table, so a slip in the policy files shows up here. Columns: COLUMNS order. */
const EXPECTED: Record<Action, string> = {
  //                                 ren lan age own  rev lea lst fin sup adm
  'listing.browse':               'Y   Y   Y   Y    Y   Y   Y   Y   Y   Y',
  'listing.view_early_access':    'Y   -   -   -    Y   Y   -   -   -   Y',
  'listing.create':               '-   Y   -   -    -   -   -   -   -   -',
  'listing.edit_core':            '-   Own -   -    -   -   -   -   -   -',
  'listing.edit_content':         '-   Own Mand Mand -  -   -   -   -   -',
  'listing.view_private_minimum': '-   Own -   -    -   -   -   -   -   -',
  'listing.change_availability':  '-   Own -   -    -   -   -   -   -   -',
  'listing.review':               '-   -   -   -    -   -   Y   -   -   -',
  'mandate.manage':               '-   Own -   -    -   -   -   -   -   -',
  'mandate.respond':              '-   -   Y   Y    -   -   -   -   -   -',
  'inquiry.start':                'Y   -   -   -    -   -   -   -   -   -',
  'inspection.respond':           '-   Own Mand Mand -  -   -   -   -   -',
  'offer.make':                   'Party - -   -    -   -   -   -   -   -',
  'counter.make':                 '-   Party Party Party - - - - - -',
  'counter.accept':               'Party - -   -    -   -   -   -   -   -',
  'deal.take_part':               'Party Party Party Party - - - - - -',
  'deal.decide':                  'Party - -   -    -   -   -   -   -   -',
  'terms.accept':                 '-   Party - -    -   -   -   -   -   -',
  'terms.agree_and_pay':          'Party - -   -    -   -   -   -   -   -',
  'move_in.confirm':              'Party Party - -  -   -   -   -   -   -',
  'deal.view':                    'Party Party Party Party Y Y - Y - Y',
  'deal.search':                  '-   -   -   -    Y   Y   -   Y   Y   Y',
  'cancellation.request':         'Party Party -   -    -   -   -   -   -   -',
  'cancellation.answer':          '-   Party -   -    -   -   -   -   -   -',
  'reconciliation.view':          '-   -   -   -    -   -   -   Y   -   Y',
  'reconciliation.resolve':       '-   -   -   -    -   -   -   Y   -   -',
  'payment_report.view':          '-   -   -   -    Y   Y   -   Y   -   Y',
  'case.raise':                   'Party Party Party Party - - - - - -',
  'case.view':                    'Party Party Party Party Y Y - - - Y',
  'case.add_evidence':            'Party Party Party Party Y Y - - - -',
  'case.request_review':          'Party Party Party Party - - - - - -',
  'case.queue':                   '-   -   -   -    Y   Y   -   -   -   -',
  'case.work':                    '-   -   -   -    Y   Y   -   -   -   -',
  'case.assign':                  '-   -   -   -    -   Y   -   -   -   -',
  'case.decide':                  '-   -   -   -    Y   Y   -   -   -   -',
  'case.approve_high_value':      '-   -   -   -    -   Y   -   -   -   -',
  'case.handle_review':           '-   -   -   -    Y   Y   -   -   -   -',
  'payout_account.change':        '-   Own Own Own  -   -   -   -   -   -',
  'payout.view':                  '-   Own Own Own  -   -   -   Y   -   Y',
  'plan.buy':                     'Y   Y   Y   Y    -   -   -   -   -   -',
  'report.view_agents':           '-   Own -   -    -   -   -   -   -   -',
  'crm.view':                     '-   -   Own Own  -   -   -   -   -   -',
  'review.post':                  'Party Party - -  -   -   -   -   -   -',
  'review.reply':                 '-   -   Own Own  -   -   -   -   -   -',
  'review.hide':                  '-   -   -   -    -   -   -   -   -   Y',
  'account.data_request':         'Own Own Own Own  -   -   -   -   -   -',
  'config.propose':               '-   -   -   -    -   -   -   -   -   Y',
  'config.approve':               '-   -   -   -    -   -   -   -   -   Y',
  'listing.manage':              '-   Own Mand Mand -  -   -   -   -   -',
  'listing.confirm_availability':'-   Own Mand Mand -  -   -   -   -   -',
  'listing.view_for_review':     '-   -   -   -    -   -   Y   -   -   -',
  'verification.review':          '-   -   -   -    -   -   Y   -   -   -',
  'staff.reset_totp':             '-   -   -   -    -   -   -   -   -   Y',
};

describe('permission matrix (4.3)', () => {
  it('matches the table in the spec', () => {
    for (const action of ACTIONS) {
      const row = COLUMNS.map((c) => { const cell = rowOf(action).cells[c]; return cell === undefined ? '-' : typeof cell === 'string' ? cell : cell.basis; });
      expect(row, action).toEqual(EXPECTED[action].split(/\s+/));
    }
  });
  for (const action of ACTIONS) {
    for (const column of COLUMNS) {
      const cell = rowOf(action).cells[column];
      const ask = (r: Resource) => can(actorFor(column), action, r, contextFor(column));
      if (!cell) {
        it(`${action}: never for ${column}`, () => {
          // An agency owner is also an agent, so they keep what an agent may do.
          expect(ask(good(column)).allowed).toBe(column === 'agency_owner' && rowOf(action).cells.agent !== undefined);
        });
        continue;
      }
      it(`${action}: ${column} when ${typeof cell === 'string' ? cell : `${cell.basis} and ${cell.when}`}`, () => {
        expect(ask(good(column))).toEqual({ allowed: true });
        for (const reason of reasons(cell)) expect(ask({ ...good(column), ...BREAK[reason] }).allowed, `without ${reason}`).toBe(false);
        // A fact nobody loaded counts against the actor.
        if (reasons(cell).length > 0) expect(ask({ relatedStaffIds: [] }).allowed).toBe(false);
      });
    }
  }
});

describe('codes', () => {
  const as = (role: Role, action: Action, r: Resource = {}) => can({ type: 'user', id: ME, role, sessionId: 's' }, action, r, active);
  it('[R12][ERR ONLY_LANDLORD_ACCEPTS] an agent never accepts final terms, party or not', () => {
    expect(as('agent', 'terms.accept', good('agent'))).toMatchObject({ code: 'ONLY_LANDLORD_ACCEPTS' });
    expect(can(actorFor('agency_owner'), 'terms.accept', good('agency_owner'), contextFor('agency_owner'))).toMatchObject({ code: 'ONLY_LANDLORD_ACCEPTS' });
    expect(as('renter', 'terms.accept', good('renter'))).toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
  });
  it('[ERR MANDATE_SCOPE][ERR NOT_A_PARTY][ERR NOT_FOUND][ERR PLAN_REQUIRED] say why, without revealing hidden records', () => {
    expect(as('agent', 'listing.edit_content', { mandate, editField: 'features' })).toMatchObject({ code: 'MANDATE_SCOPE' });
    expect(as('renter', 'offer.make', {})).toMatchObject({ code: 'NOT_A_PARTY' });
    expect(as('landlord', 'listing.edit_core', { ownerId: OTHER })).toMatchObject({ code: 'NOT_FOUND' });
    expect(as('renter', 'listing.view_early_access', {})).toMatchObject({ code: 'NOT_FOUND' });
    expect(as('agent', 'crm.view', { ownerId: ME, ...BREAK['plan_allows'] })).toMatchObject({ code: 'PLAN_REQUIRED', details: { plan: 'agent_pro' } });
  });
  it('[R9] only the owning landlord sees the private minimum', () => {
    for (const c of COLUMNS) expect(can(actorFor(c), 'listing.view_private_minimum', good(c), contextFor(c)).allowed, c).toBe(c === 'landlord');
  });
});

describe('rules in 4.4', () => {
  const agent: Actor = { type: 'user', id: ME, role: 'agent', sessionId: 's' };
  const party = (role: Role, accessEndedAt: Date | null = null) => ({ participants: [{ userId: ME, role, accessEndedAt }] });
  it('one active role: a landlord session can’t act on a deal where the person is the renter', () =>
    expect(can(actorFor('landlord'), 'counter.make', party('renter'), active)).toMatchObject({ code: 'ROLE_NOT_ALLOWED' }));
  it('deal access needs a live participant row', () =>
    expect(can(actorFor('renter'), 'deal.view', party('renter', new Date(0)), active)).toMatchObject({ code: 'NOT_A_PARTY' }));
  it('[E7][FR-8.7] an agent needs an active mandate, unless they hosted the inspection before it ended', () => {
    const ended = { ...party('agent'), mandate: { ...mandate, active: false } };
    expect(can(agent, 'deal.view', ended, active).allowed).toBe(false);
    expect(can(agent, 'deal.view', { ...ended, agentHostedInspection: true }, active).allowed).toBe(true);
    expect(can(agent, 'deal.view', { ...party('agent'), mandate: { ...mandate, agentId: OTHER } }, active).allowed).toBe(false);
  });
  it('an agency owner sees a member’s work only while the agency shares it', () => {
    const theirs = (teamSharing: boolean): Resource => ({ participants: [{ userId: OTHER, role: 'agent', accessEndedAt: null }], mandate: { ...mandate, agentId: OTHER, agencyOwnerId: ME, teamSharing } });
    const ask = (action: Action, r: Resource) => can(agent, action, r, { ...active, isAgencyOwner: true }).allowed;
    for (const action of ['deal.view', 'inspection.respond'] as const) { expect(ask(action, theirs(true))).toBe(true); expect(ask(action, theirs(false))).toBe(false); }
    expect(can(agent, 'deal.view', theirs(true), active).allowed).toBe(false); // not the owner
  });
  it('[ERR ACCOUNT_SUSPENDED] a suspended account sees open deals, cases and payouts, and nothing else', () => {
    for (const action of ACTIONS) {
      for (const c of ['renter', 'landlord', 'agent'] as const) {
        const ask = (r: Resource, accountStatus = 'suspended') => can(actorFor(c), action, r, { accountStatus });
        if (!ALLOWED_WHEN_SUSPENDED.includes(action)) expect(ask(good(c)), action).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
        else { expect(ask({ ...good(c), open: false })).toMatchObject({ code: 'ACCOUNT_SUSPENDED' }); expect(ask(good(c), 'locked').allowed).toBe(false); }
      }
    }
    expect(can(actorFor('renter'), 'deal.view', good('renter'), { accountStatus: 'suspended' }).allowed).toBe(true);
  });
  it('staff can’t act on a case where they are related to a party, or where nobody checked', () => {
    for (const relatedStaffIds of [[ME], undefined]) {
      const r: Resource = { ...good('case_lead') };
      if (relatedStaffIds) r.relatedStaffIds = relatedStaffIds; else delete r.relatedStaffIds;
      expect(can(actorFor('case_lead'), 'case.decide', r, active).allowed).toBe(false);
    }
  });
  it('staff roles add up', () => {
    const both: Actor = { type: 'staff', id: ME, roles: ['support', 'listing_reviewer'], sessionId: 's' };
    expect(can(both, 'deal.search', {}, active).allowed && can(both, 'listing.review', {}, active).allowed).toBe(true);
  });
  it('jobs and partner events hold no permissions', () => {
    for (const actor of [{ type: 'system', job: 'x' }, { type: 'partner', eventId: 'e' }] as Actor[]) for (const a of ACTIONS) expect(can(actor, a, good('renter'), active).allowed).toBe(false);
  });
});

describe('[R27] case reviews', () => {
  it('[R27] nobody handles a review of their own decision', () => {
    for (const c of ['case_reviewer', 'case_lead'] as const) {
      const allowed = (deciderId?: string) => { const { deciderId: _, ...r } = good(c); return can(actorFor(c), 'case.handle_review', deciderId ? { ...r, deciderId } : r, active).allowed; };
      expect([allowed(OTHER), allowed(ME), allowed()]).toEqual([true, false, false]); // and not when nobody knows who decided
      const approver = (deciderApproverId: string | null) => can(actorFor(c), 'case.handle_review', { ...good(c), deciderApproverId }, active).allowed;
      expect([approver(OTHER), approver(ME), approver(null)]).toEqual([true, false, true]);
    }
  });
});

describe('disclosure', () => {
  it('[R10] phones only while the payment is confirmed, and only to live parties', () => {
    expect(mayShowPhone({ isLiveParty: true }, 'FUNDED')).toBe(true);
    for (const s of ['AWAITING_PAYMENT', 'PAYMENT_PROCESSING', 'REFUNDED'] as const) expect(mayShowPhone({ isLiveParty: true }, s)).toBe(false);
    expect(mayShowPhone({ isLiveParty: false }, 'FUNDED')).toBe(false);
  });
  it('[R10] the address only to the owner, the mandated agent and renters with a confirmed inspection', () => {
    const f = { ownerId: 'o', mandatedAgentId: 'a', hasConfirmedInspection: false };
    expect(['o', 'a', 'r'].map((viewerId) => mayShowAddress({ ...f, viewerId }))).toEqual([true, true, false]);
    expect(mayShowAddress({ ...f, viewerId: 'r', hasConfirmedInspection: true })).toBe(true);
  });
  it('serializers leave out anything not listed for the viewer', () => {
    const view = defineView<{ id: string; rent: number; private_minimum: number }>()({ renter: ['id', 'rent'], owner: ['id', 'rent', 'private_minimum'] });
    const row = { id: '1', rent: 2, private_minimum: 1, new_column: 'x' };
    expect(view('renter', row)).toEqual({ id: '1', rent: 2 });
    expect(view('owner', row)).toEqual({ id: '1', rent: 2, private_minimum: 1 });
  });
});

import * as fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEAL_STATUSES, type Actor, type CaseDecisionView, type DealStatus, type Ports, type Role, type StaffRole, type Tx } from '../../src/contracts/index.js';
import { canRelease } from '../../src/domain/deal/can-release.js';
import type { TransitionContext } from '../../src/domain/deal/guards.js';
import { HELD, stageFor, statusView } from '../../src/domain/deal/states.js';
import { evaluate, type EvaluateInput } from '../../src/domain/deal/transition-deal.js';
import { DEAL_EVENTS, TRANSITIONS, transitionsFor, type DealEvent } from '../../src/domain/deal/transitions.js';
import type { Config } from '../../src/platform/config/index.js';
import { CONFIG_KEYS, type ConfigKey } from '../../src/platform/config/keys.js';
import { CONFIG_SEED } from '../../src/platform/config/seed.js';
import { AppError, type ErrorCode } from '../../src/platform/errors/index.js';
import { kobo, naira } from '../../src/platform/money/index.js';
import { World } from '../fakes/ports.js';
import { WORKED_DEAL } from '../fixtures/worked-deal.js';

const NOW = new Date('2026-12-14T09:00:00Z');
const PAST = new Date('2026-12-14T08:00:00Z');
const FUTURE = new Date('2026-12-14T10:00:00Z');
const IDS = { renter: 'r', landlord: 'l', agent: 'a' } as const;
const user = (role: Role): Actor => ({ type: 'user', id: IDS[role], role, sessionId: 's' });
const staff = (role: StaffRole = 'case_lead'): Actor => ({ type: 'staff', id: 'staff-1', roles: [role], sessionId: 's' });
const job: Actor = { type: 'system', job: 'test' };
const partner: Actor = { type: 'partner', eventId: 'e' };
const config = { getConfig: async (k: ConfigKey) => CONFIG_KEYS[k].parse(CONFIG_SEED[k]) } as unknown as Config;

let world: World;
let deal: EvaluateInput['deal'];
let heldElsewhere: boolean;
beforeEach(() => {
  world = new World();
  world.listing = { id: 'x', ownerId: 'l', status: 'live', showingMode: 'agent', annualRent: WORKED_DEAL.annualRent, cautionDeposit: WORKED_DEAL.cautionDeposit, openToOffers: true, earlyAccessUntil: null, currentVersion: 1, title: 'Flat', areaName: 'Lekki' };
  world.inspection = 'completed';
  world.payoutAccountActive = true;
  world.agreedTerms = { version: 1, renterTotal: WORKED_DEAL.renterPays };
  world.held = WORKED_DEAL.renterPays;
  heldElsewhere = false;
  deal = { id: 'd', listingId: 'x', renterId: 'r', landlordId: 'l', agentId: 'a', currentTermsVersion: 1, agreedTermsVersion: 1, payBy: FUTURE, moveInOn: '2026-12-20', renterConfirmedAt: null, landlordConfirmedAt: null, heldForReportAt: null };
});
const bid = (set: object = {}) => { world.bids.set('b', { id: 'b', dealId: 'd', side: 'landlord_side', status: 'active', annualRent: naira(2_300_000), moveInOn: '2026-12-20', expiresAt: FUTURE, ...set }); return { bidId: 'b' }; };
const decision = (outcome: 'release' | 'refund', set: Partial<CaseDecisionView> = {}) => {
  world.decisions.set('dec', { id: 'dec', caseId: 'c', dealId: 'd', outcome, refundAmount: null, approvalStatus: 'approved', decidedBy: 'staff-1', approvedBy: 'staff-2', ...set });
  return { decisionId: 'dec' };
};
const run = async (from: DealStatus | null, event: DealEvent, actor: Actor, context: TransitionContext = {}, exceptionFrom: DealStatus | null = null) => {
  const { transition, to } = await evaluate({
    tx: null as unknown as Tx, deal, actor, context, now: NOW, ports: world.ports as Ports, config, windows: { effectiveDeadline: async (at) => at },
    otherHeldDeal: async () => heldElsewhere, event, from, exceptionFrom,
  });
  return [transition.id, to];
};
const refused = async (code: ErrorCode, ...args: Parameters<typeof run>) => {
  const e: unknown = await run(...args).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect((e as AppError).code).toBe(code);
  return (e as AppError).details;
};
const bothConfirmed = () => { deal.renterConfirmedAt = PAST; deal.landlordConfirmedAt = PAST; };

describe('every other pair of state and event', () => {
  it('[ERR STATE_CHANGED] is refused with the current state', async () => {
    let checked = 0;
    for (const from of [null, ...DEAL_STATUSES]) {
      for (const event of DEAL_EVENTS) {
        if (transitionsFor(from, event).length > 0) continue;
        for (const actor of [user('renter'), staff(), job, partner]) expect(await refused('STATE_CHANGED', from, event, actor)).toEqual({ current_state: from });
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(600);
  });
  it('the table has every row T1 to T33', () =>
    expect(new Set(TRANSITIONS.map((t) => t.id))).toEqual(new Set(Array.from({ length: 33 }, (_, i) => `T${i + 1}`))));
  it('each row refuses every kind of actor it does not name', async () => {
    const everyone: [string, Actor][] = [...(['renter', 'landlord', 'agent'] as const).map((r): [string, Actor] => [r, user(r)]),
      ...(['case_reviewer', 'case_lead', 'listing_reviewer', 'finance_ops', 'support', 'admin'] as const).map((r): [string, Actor] => [r, staff(r)]), ['system', job], ['partner', partner]];
    for (const t of TRANSITIONS) {
      for (const from of t.from === 'none' ? [null] : t.from) {
        for (const event of t.events) {
          const allowed = new Set(transitionsFor(from, event).flatMap((x) => x.by));
          for (const [name, actor] of everyone.filter(([n]) => !allowed.has(n as never))) {
            const e = (await run(from, event, actor).catch((x: unknown) => x)) as AppError;
            expect(['ROLE_NOT_ALLOWED', 'ONLY_LANDLORD_ACCEPTS'], `${t.id} ${event} by ${name}`).toContain(e.code);
          }
        }
      }
    }
  });
  it('[ERR NOT_A_PARTY] refuses the right role from another deal', async () => { await refused('NOT_A_PARTY', 'INQUIRY', 'pass', { type: 'user', id: 'other', role: 'renter', sessionId: 's' }); });
});

describe('before payment', () => {
  it('[T1] opens a deal on a visible listing only', async () => {
    for (const e of ['question_asked', 'inspection_requested', 'offer_made'] as const) expect(await run(null, e, user('renter'))).toEqual(['T1', 'INQUIRY']);
    world.listingVisible = false;
    await refused('NOT_FOUND', null, 'question_asked', user('renter'));
  });
  it('[E16][T2][R23][ERR OFFER_BELOW_FLOOR] takes an offer at the floor and refuses one below it', async () => {
    expect(await run('INQUIRY', 'offer_made', user('renter'), { offerRent: naira(1_800_000) })).toEqual(['T2', 'NEGOTIATING']);
    expect(await refused('OFFER_BELOW_FLOOR', 'INQUIRY', 'offer_made', user('renter'), { offerRent: kobo(179_999_900) })).toEqual({ min_amount: { amount: 180_000_000, currency: 'NGN', display: '₦1,800,000' } });
    await refused('VALIDATION_FAILED', 'INQUIRY', 'offer_made', user('renter'));
  });
  it('[T2] takes only the listed rent when the listing is not open to offers (G-12)', async () => {
    world.listing!.openToOffers = false;
    expect(await run('INQUIRY', 'offer_made', user('renter'), { offerRent: WORKED_DEAL.annualRent })).toEqual(['T2', 'NEGOTIATING']);
    await refused('VALIDATION_FAILED', 'INQUIRY', 'offer_made', user('renter'), { offerRent: naira(2_399_999) });
  });
  it('[T3] proceeds after a completed inspection', async () => {
    expect(await run('INQUIRY', 'proceed', user('renter'))).toEqual(['T3', 'NEGOTIATING']);
    world.inspection = 'confirmed';
    await refused('VALIDATION_FAILED', 'INQUIRY', 'proceed', user('renter'));
  });
  it('[T4] lets the renter pass or withdraw', async () => {
    for (const s of ['INQUIRY', 'NEGOTIATING'] as const) for (const e of ['pass', 'withdraw'] as const) expect(await run(s, e, user('renter'))).toEqual(['T4', 'CLOSED_PASSED']);
    await refused('STATE_CHANGED', 'TERMS_PENDING_LANDLORD', 'pass', user('renter'));
  });
  it('[T5][ERR BID_NOT_ACTIVE][ERR OFFER_EXPIRED] accepts the other side’s active bid', async () => {
    expect(await run('NEGOTIATING', 'bid_accepted', user('renter'), bid())).toEqual(['T5', 'TERMS_PENDING_LANDLORD']);
    expect(await run('NEGOTIATING', 'bid_accepted', user('landlord'), bid({ side: 'renter' }))).toEqual(['T5', 'TERMS_PENDING_LANDLORD']);
    await refused('ROLE_NOT_ALLOWED', 'NEGOTIATING', 'bid_accepted', user('landlord'), bid());
    await refused('OFFER_EXPIRED', 'NEGOTIATING', 'bid_accepted', user('renter'), bid({ expiresAt: NOW }));
    await refused('BID_NOT_ACTIVE', 'NEGOTIATING', 'bid_accepted', user('renter'), bid({ status: 'superseded' }));
    await refused('BID_NOT_ACTIVE', 'NEGOTIATING', 'bid_accepted', user('renter'), bid({ dealId: 'another' }));
    await refused('BID_NOT_ACTIVE', 'NEGOTIATING', 'bid_accepted', user('renter'));
  });
  it('[R12][T5][T6][ERR ONLY_LANDLORD_ACCEPTS] an agent accepts nothing', async () => {
    await refused('ONLY_LANDLORD_ACCEPTS', 'NEGOTIATING', 'bid_accepted', user('agent'), bid({ side: 'renter' }));
    await refused('ONLY_LANDLORD_ACCEPTS', 'TERMS_PENDING_LANDLORD', 'landlord_approved', user('agent'));
  });
  it('[T6][ERR PAYOUT_ACCOUNT_REQUIRED][ERR LISTING_HELD] the landlord approves with a payout account and a free listing', async () => {
    const approve = ['TERMS_PENDING_LANDLORD', 'landlord_approved', user('landlord')] as const;
    expect(await run(...approve)).toEqual(['T6', 'AWAITING_PAYMENT']);
    heldElsewhere = true;
    await refused('LISTING_HELD', ...approve);
    world.payoutAccountActive = false;
    await refused('PAYOUT_ACCOUNT_REQUIRED', ...approve);
  });
  it('[E21] a deal held for a report can’t move towards payment', async () => {
    deal.heldForReportAt = PAST;
    expect(await refused('STATE_CHANGED', 'TERMS_PENDING_LANDLORD', 'landlord_approved', user('landlord'))).toMatchObject({ held_for_report: true });
    await refused('STATE_CHANGED', 'AWAITING_PAYMENT', 'payment_started', user('renter'));
  });
  it('[T7] the landlord sends terms back', async () => { for (const e of ['landlord_declined', 'landlord_changed'] as const) expect(await run('TERMS_PENDING_LANDLORD', e, user('landlord'))).toEqual(['T7', 'NEGOTIATING']); });
  it('[T8] changed terms keep the deal awaiting payment', async () => expect(await run('AWAITING_PAYMENT', 'terms_changed', user('landlord'))).toEqual(['T8', 'AWAITING_PAYMENT']));
  it('[T9] so does declining a version', async () => expect(await run('AWAITING_PAYMENT', 'renter_declined_version', user('renter'))).toEqual(['T9', 'AWAITING_PAYMENT']));
  it('[T10][R8][ERR TERMS_CHANGED] the renter pays only the version they agreed to', async () => {
    const pay = ['AWAITING_PAYMENT', 'payment_started', user('renter')] as const;
    expect(await run(...pay, { termsVersion: 1 })).toEqual(['T10', 'PAYMENT_PROCESSING']);
    await refused('TERMS_CHANGED', ...pay, { termsVersion: 2 });
    deal.currentTermsVersion = 2;
    expect(await refused('TERMS_CHANGED', ...pay)).toEqual({ current_version: 2 });
    deal.currentTermsVersion = 1;
    world.agreedTerms = null;
    await refused('TERMS_CHANGED', ...pay);
  });
  it('[T10][R10][FR-6.4] payment needs a confirmed inspection (G-37) and time left', async () => {
    const pay = ['AWAITING_PAYMENT', 'payment_started', user('renter')] as const;
    world.inspection = 'none';
    expect(await refused('VALIDATION_FAILED', ...pay)).toEqual({ fields: { inspection: 'required' } });
    deal.payBy = PAST;
    await refused('OFFER_EXPIRED', ...pay);
  });
  it('[T11] expires only once pay-by has passed', async () => {
    await refused('STATE_CHANGED', 'AWAITING_PAYMENT', 'pay_by_passed', job);
    deal.payBy = PAST;
    expect(await run('AWAITING_PAYMENT', 'pay_by_passed', job)).toEqual(['T11', 'PAYMENT_EXPIRED']);
  });
  it('[T30] closes with the listing', async () => { for (const s of ['INQUIRY', 'NEGOTIATING', 'TERMS_PENDING_LANDLORD'] as const) expect(await run(s, 'listing_closed', job)).toEqual(['T30', 'CLOSED_BEFORE_PAYMENT']); });
});

describe('payment', () => {
  it('[T12][ERR NAME_MISMATCH] funds on the exact amount from the right payer', async () => {
    const confirm = (amount = WORKED_DEAL.renterPays, payerNameMatch: boolean | null = true) => ['PAYMENT_PROCESSING', 'payment_confirmed', partner, { payment: { amount, payerNameMatch } }] as const;
    expect(await run(...confirm())).toEqual(['T12', 'FUNDED']);
    await refused('VALIDATION_FAILED', ...confirm(kobo(278_799_999)));
    await refused('NAME_MISMATCH', ...confirm(WORKED_DEAL.renterPays, false));
    await refused('NAME_MISMATCH', ...confirm(WORKED_DEAL.renterPays, null));
    await refused('VALIDATION_FAILED', 'PAYMENT_PROCESSING', 'payment_confirmed', partner);
  });
  it('[T13][T14] a failed payment can be retried until pay-by, then the deal expires', async () => {
    for (const e of ['payment_failed', 'payment_returned'] as const) expect(await run('PAYMENT_PROCESSING', e, partner)).toEqual(['T13', 'AWAITING_PAYMENT']);
    await refused('STATE_CHANGED', 'PAYMENT_PROCESSING', 'payment_unpaid', job);
    deal.payBy = NOW;
    for (const e of ['payment_failed', 'payment_returned'] as const) expect(await run('PAYMENT_PROCESSING', e, partner)).toEqual(['T14', 'PAYMENT_EXPIRED']);
    expect(await run('PAYMENT_PROCESSING', 'payment_unpaid', job)).toEqual(['T14', 'PAYMENT_EXPIRED']);
  });
});

describe('after payment', () => {
  it('[T15][ERR MOVE_IN_NOT_DUE] waits for the move-in date in Lagos', async () => {
    await refused('MOVE_IN_NOT_DUE', 'FUNDED', 'move_in_date_reached', job);
    deal.moveInOn = '2026-12-14';
    expect(await run('FUNDED', 'move_in_date_reached', job)).toEqual(['T15', 'AWAITING_MOVE_IN_CONFIRMATION']);
  });
  it('[T16] any party raises a case', async () => { for (const s of ['FUNDED', 'AWAITING_MOVE_IN_CONFIRMATION'] as const) for (const r of ['renter', 'landlord', 'agent'] as const) expect(await run(s, 'case_raised', user(r))).toEqual(['T16', 'DISPUTED']); });
  it('[T17] cancellation is only before the move-in date', async () => {
    expect(await run('FUNDED', 'cancellation_requested', user('renter'))).toEqual(['T17', 'CANCELLATION_REQUESTED']);
    deal.moveInOn = '2026-12-14';
    await refused('STATE_CHANGED', 'FUNDED', 'cancellation_requested', user('landlord'));
  });
  it('[T18][R3][ERR CASE_OPEN] releases on both confirmations with no blocking case', async () => {
    const confirm = ['AWAITING_MOVE_IN_CONFIRMATION', 'second_confirmation', user('landlord')] as const;
    deal.renterConfirmedAt = PAST;
    expect(await refused('STATE_CHANGED', ...confirm)).toMatchObject({ waiting_for: ['landlord'] });
    deal.landlordConfirmedAt = PAST;
    expect(await run(...confirm)).toEqual(['T18', 'RELEASE_APPROVED']);
    world.caseBlocks = true;
    await refused('CASE_OPEN', ...confirm);
  });
  it('[T18][R4] a job can’t release even with both confirmations recorded', async () => {
    bothConfirmed();
    await refused('ROLE_NOT_ALLOWED', 'AWAITING_MOVE_IN_CONFIRMATION', 'second_confirmation', job);
  });
  it('[T19][FR-12.3][R4] day 4 at 09:00 opens a case and moves no money (G-32)', async () => {
    deal.moveInOn = '2026-12-10'; // day 4 is the 14th, and NOW is 10:00 in Lagos
    expect(await run('AWAITING_MOVE_IN_CONFIRMATION', 'move_in_overdue', job)).toEqual(['T19', 'AWAITING_MOVE_IN_CONFIRMATION']);
    deal.moveInOn = '2026-12-11';
    await refused('MOVE_IN_NOT_DUE', 'AWAITING_MOVE_IN_CONFIRMATION', 'move_in_overdue', job);
    deal.moveInOn = '2026-12-10';
    bothConfirmed();
    await refused('STATE_CHANGED', 'AWAITING_MOVE_IN_CONFIRMATION', 'move_in_overdue', job);
  });
  it('[T20] a cancellation refunds when the landlord agrees or staff decide (G-04)', async () => {
    expect(await run('CANCELLATION_REQUESTED', 'cancellation_agreed', user('landlord'))).toEqual(['T20', 'REFUND_PENDING']);
    await refused('ROLE_NOT_ALLOWED', 'CANCELLATION_REQUESTED', 'cancellation_agreed', user('renter'));
    expect(await run('CANCELLATION_REQUESTED', 'case_decided_refund', staff(), decision('refund'))).toEqual(['T20', 'REFUND_PENDING']);
  });
  it('[T21][T32] staff release with a written, approved decision (G-01, G-03)', async () => {
    for (const [from, id] of [['DISPUTED', 'T21'], ['AWAITING_MOVE_IN_CONFIRMATION', 'T32']] as const) {
      expect(await run(from, 'case_decided_release', staff(), decision('release'))).toEqual([id, 'RELEASE_APPROVED']);
      await refused('CASE_OPEN', from, 'case_decided_release', staff());
      await refused('CASE_OPEN', from, 'case_decided_release', staff(), decision('refund'));
      await refused('CASE_OPEN', from, 'case_decided_release', staff(), decision('release', { dealId: 'another' }));
      // Without both confirmations a second person must approve, whatever the amount.
      await refused('CASE_OPEN', from, 'case_decided_release', staff(), decision('release', { approvalStatus: 'not_required', approvedBy: null }));
      await refused('CASE_OPEN', from, 'case_decided_release', staff(), decision('release', { approvedBy: 'staff-1' }));
      await refused('CASE_OPEN', from, 'case_decided_release', staff(), decision('release', { approvalStatus: 'pending', approvedBy: null }));
    }
  });
  it('[T22][T33][FR-14.4] staff refund, with a second approval above the threshold', async () => {
    const single = { approvalStatus: 'not_required', approvedBy: null } as const;
    for (const [from, id] of [['DISPUTED', 'T22'], ['AWAITING_MOVE_IN_CONFIRMATION', 'T33']] as const) {
      world.held = naira(5_000_000);
      expect(await run(from, 'case_decided_refund', staff(), decision('refund', single))).toEqual([id, 'REFUND_PENDING']);
      world.held = kobo(500_000_001);
      await refused('CASE_OPEN', from, 'case_decided_refund', staff(), decision('refund', single));
      await refused('CASE_OPEN', from, 'case_decided_refund', staff(), decision('release'));
      expect(await run(from, 'case_decided_refund', staff(), decision('refund'))).toEqual([id, 'REFUND_PENDING']);
    }
  });
  it('[T23][T24][T25][T26][T27] settle, fail, recover and refund', async () => {
    expect(await run('RELEASE_APPROVED', 'transfers_instructed', job)).toEqual(['T23', 'SETTLEMENT_PROCESSING']);
    expect(await run('SETTLEMENT_PROCESSING', 'all_payouts_paid', partner)).toEqual(['T24', 'SETTLED']);
    expect(await run('SETTLEMENT_PROCESSING', 'payout_failed', partner)).toEqual(['T25', 'PAYOUT_FAILED']);
    expect(await run('PAYOUT_FAILED', 'all_payouts_paid', partner)).toEqual(['T26', 'SETTLED']);
    expect(await run('REFUND_PENDING', 'refund_completed', partner)).toEqual(['T27', 'REFUNDED']);
  });
  it('[T28][T31] an exception returns only with two people’s approval (G-05)', async () => {
    const holding = ['FUNDED', 'CANCELLATION_REQUESTED', 'DISPUTED', 'AWAITING_MOVE_IN_CONFIRMATION', 'RELEASE_APPROVED', 'SETTLEMENT_PROCESSING', 'PAYOUT_FAILED', 'REFUND_PENDING'] as const;
    for (const s of holding) expect(await run(s, 'ledger_mismatch', job)).toEqual(['T28', 'SETTLEMENT_EXCEPTION']);
    const approval = { id: 'ap', kind: 'exception_resolution', payload: { deal_id: 'd' }, status: 'approved', makerId: 'm', checkerId: 'c' };
    const resolve = ['SETTLEMENT_EXCEPTION', 'exception_resolved', staff('finance_ops'), { approvalId: 'ap' }, 'DISPUTED'] as const;
    await refused('ROLE_NOT_ALLOWED', ...resolve);
    world.approvals.set('ap', approval);
    expect(await run(...resolve)).toEqual(['T31', 'DISPUTED']);
    for (const bad of [{ checkerId: 'm' }, { checkerId: null }, { status: 'pending' }, { payload: { deal_id: 'another' } }, { kind: 'config' }]) {
      world.approvals.set('ap', { ...approval, ...bad });
      await refused('ROLE_NOT_ALLOWED', ...resolve);
    }
  });
  it('[T29] a refused cancellation goes back to where the date says (G-04)', async () => {
    expect(await run('CANCELLATION_REQUESTED', 'cancellation_not_upheld', staff())).toEqual(['T29', 'FUNDED']);
    deal.moveInOn = '2026-12-14';
    expect(await run('CANCELLATION_REQUESTED', 'cancellation_not_upheld', staff())).toEqual(['T29', 'AWAITING_MOVE_IN_CONFIRMATION']);
  });
});

describe('money after the end', () => {
  it('[E3][FR-11.2] a late payment never revives an expired deal (G-08)', async () => {
    for (const e of ['payment_confirmed', 'payment_started'] as const) for (const actor of [partner, user('renter')]) await refused('STATE_CHANGED', 'PAYMENT_EXPIRED', e, actor);
  });
  it('[E12] a refund decided after settlement leaves the deal settled (G-07)', async () => {
    for (const e of ['case_decided_refund', 'refund_completed', 'cancellation_requested'] as const) await refused('STATE_CHANGED', 'SETTLED', e, staff(), decision('refund'));
  });
});

describe('release safety', () => {
  const actors: Actor[] = [user('renter'), user('landlord'), user('agent'), staff(), staff('finance_ops'), job, partner];
  it('[R3][R4] random event sequences never release without both confirmations or an approved decision, and never through a job', async () => {
    const step = fc.record({
      any: fc.constantFrom(...DEAL_EVENTS), pick: fc.option(fc.nat(100)), actor: fc.constantFrom(...actors), renter: fc.boolean(), landlord: fc.boolean(), blocks: fc.boolean(),
      approval: fc.constantFrom('not_required', 'pending', 'approved', 'rejected' as const), outcome: fc.constantFrom('release', 'refund' as const), late: fc.boolean(), moveIn: fc.constantFrom('2026-12-10', '2026-12-20'),
    });
    let released = 0;
    await fc.assert(fc.asyncProperty(fc.constantFrom(...DEAL_STATUSES), fc.array(step, { minLength: 1, maxLength: 30 }), async (start, steps) => {
      let status: DealStatus = start;
      let before: DealStatus | null = null;
      for (const s of steps) {
        Object.assign(deal, { renterConfirmedAt: s.renter ? PAST : null, landlordConfirmedAt: s.landlord ? PAST : null, payBy: s.late ? PAST : FUTURE, moveInOn: s.moveIn });
        world.caseBlocks = s.blocks;
        const context = { ...bid({ side: s.renter ? 'renter' : 'landlord_side' }), ...decision(s.outcome, { approvalStatus: s.approval as 'approved', approvedBy: s.approval === 'approved' ? 'staff-2' : null }), offerRent: WORKED_DEAL.annualRent, payment: { amount: WORKED_DEAL.renterPays, payerNameMatch: true } };
        // Half the time, choose among events this state knows, or most runs would never get near a release.
        const known = DEAL_EVENTS.filter((e) => transitionsFor(status, e).length > 0);
        const guided = s.pick !== null && known.length > 0;
        const event = guided ? known[s.pick! % known.length]! : s.any;
        const allowed = guided ? transitionsFor(status, event).flatMap((t) => t.by) : [];
        const fitting = actors.filter((a) => allowed.some((by) => (a.type === 'user' ? a.role === by : a.type === 'staff' ? a.roles.includes(by as never) : a.type === by)));
        const actor = fitting.length > 0 ? fitting[s.pick! % fitting.length]! : s.actor;
        const next = await run(status, event, actor, context, before).catch((e: unknown) => { if (!(e instanceof AppError)) throw e; return null; });
        if (!next) continue;
        const to = next[1] as DealStatus;
        // Coming back from an exception isn't a new release; its own test covers the approval.
        if (to === 'RELEASE_APPROVED' && event !== 'exception_resolved') {
          released++;
          expect(['user', 'staff']).toContain(actor.type);
          expect(s.blocks).toBe(false);
          expect((s.renter && s.landlord) || (s.outcome === 'release' && s.approval === 'approved')).toBe(true);
        }
        if (to === 'REFUND_PENDING') expect(['user', 'staff']).toContain(actor.type);
        if (event === 'ledger_mismatch') before = status;
        status = to;
      }
    }), { numRuns: 12_000 });
    expect(released).toBeGreaterThan(50); // the property must have had something to check
  }, 60_000);
  it('canRelease accepts one person’s decision only below the threshold with both confirmations', () => {
    const facts = { dealId: 'd', renterConfirmedAt: PAST, landlordConfirmedAt: PAST, caseBlocks: false, held: naira(5_000_000), makerCheckerAbove: naira(5_000_000), secondCheckWithoutBothConfirmations: true,
      decision: { id: 'x', caseId: 'c', dealId: 'd', outcome: 'release', refundAmount: null, approvalStatus: 'not_required', decidedBy: 'm', approvedBy: null } as CaseDecisionView };
    expect(canRelease(facts)).toEqual({ ok: true, via: 'case_decision' });
    expect(canRelease({ ...facts, held: kobo(500_000_001) }).ok).toBe(false);
    expect(canRelease({ ...facts, landlordConfirmedAt: null }).ok).toBe(false);
    expect(canRelease({ ...facts, landlordConfirmedAt: null, secondCheckWithoutBothConfirmations: false }).ok).toBe(true);
    expect(canRelease({ ...facts, decision: null })).toEqual({ ok: true, via: 'joint_confirmation' });
  });
});

describe('what each app shows', () => {
  it('[XR-01] every state has words for every role, with no blanks left in them', () => {
    for (const s of DEAL_STATUSES) for (const r of ['renter', 'landlord', 'agent'] as const) for (const moveInOn of ['2027-01-01', null]) {
      const v = statusView(s, r, { moveInOn });
      expect(v.status_label.length && v.headline.length, `${s} ${r}`).toBeTruthy();
      expect(v.status_label + v.headline).not.toMatch(/[{}]/);
    }
    expect(statusView('FUNDED', 'renter', { moveInOn: '2027-01-01' }).status_label).toBe('Paid, move in by 1 Jan');
    for (const r of ['landlord', 'agent'] as const) expect(statusView('FUNDED', r, { moveInOn: '2027-01-01' }).status_label).toBe('Paid, waiting for move-in');
  });
  it('[R12] an agent is never told to approve terms or confirm move-in', () => {
    for (const s of DEAL_STATUSES) expect(['approve_terms', 'agree_and_pay', 'confirm_move_in']).not.toContain(statusView(s, 'agent', { moveInOn: null }).next_action);
  });
  it('maps states to stages', () => {
    expect(['INQUIRY', 'NEGOTIATING', 'AWAITING_PAYMENT', 'DISPUTED', 'SETTLED', 'CLOSED_PASSED'].map((s) => stageFor(s as DealStatus))).toEqual(['inspect', 'negotiate', 'review_and_pay', 'paid_to_partner', 'move_in', null]);
    expect(HELD).toContain('SETTLEMENT_EXCEPTION');
  });
});

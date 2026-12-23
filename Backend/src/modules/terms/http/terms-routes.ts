import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DEAL_STATUSES, type Tx } from '../../../contracts/index.js';
import { moneyView, toMoney } from '../../../policies/terms-view.js';
import { defineView } from '../../../policies/serializer.js';
import { fail } from '../../../platform/errors/index.js';
import type { App } from '../../../platform/http/app.js';
import { actorOf, idempotent, optionalIfMatch, requireIfMatch, uuidParam } from '../../../platform/http/request.js';
import { moneyIn, naira } from '../../../platform/money/index.js';
import { addMinutes, deadline } from '../../../platform/time/index.js';
import type { Outcome, Wanted } from '../service.js';
import type { Services } from '../services.js';
import type { User } from '../store.js';

/** Every role reaches the policy, which is what tells an agent that only the landlord accepts (R12). */
const everyRole = { roles: ['renter', 'landlord', 'agent'] } as const;
const userOf = (req: FastifyRequest): User => { const a = actorOf(req); if (a.type !== 'user') throw fail('ROLE_NOT_ALLOWED'); return a; };
const when = z.iso.datetime();
const day = z.iso.date();
const moment = z.object({ at: when, display_lagos: z.string() });
const versionParam = z.object({ id: z.uuid(), version: z.coerce.number().int().min(1).max(1_000_000) });
const empty = z.strictObject({});
const LINK_MINUTES = 15;

const termsPage = z.object({
  ...moneyView.shape, tenancy_start: day, tenancy_end: day, landlord_approved_at: when.nullable(), renter_agreed_at: when.nullable(), current: z.boolean().describe('The version in force'),
  agreement: z.object({ url: z.string(), expires_at: when }).nullable().describe('A link to the PDF. Null for the few seconds it takes to make; until then nobody can approve or agree'),
  payout_account_ready: z.boolean().optional().describe('For the landlord: approving needs one, and a new account takes 48 hours to be ready'),
}).meta({ id: 'Terms' });
type TermsPage = z.infer<typeof termsPage>;
const shared = ['version', 'status', 'proposed_by', 'lines', 'tenancy_start', 'tenancy_end', 'landlord_approved_at', 'renter_agreed_at', 'current', 'agreement'] as const satisfies readonly (keyof TermsPage)[];
const pageFor = defineView<TermsPage>()({ renter: [...shared, 'total_to_pay'], agent: [...shared, 'commission'], landlord: [...shared, 'you_receive', 'below_private_minimum', 'payout_account_ready'] });

/** Amounts are left out: they differ by role, and this answer is kept for replays. */
const termsState = z.object({
  version: z.int(), status: moneyView.shape.status, deal: z.object({ id: z.uuid(), status: z.enum(DEAL_STATUSES), version: z.int(), current_terms_version: z.int().nullable(), agreed_terms_version: z.int().nullable(), pay_by: moment.nullable() }),
}).meta({ id: 'TermsState' });
const toState = ({ deal: d, row }: Outcome): z.infer<typeof termsState> => ({
  version: row.version, status: row.status as 'approved',
  deal: { id: d.id, status: d.status, version: d.version, current_terms_version: d.currentTermsVersion, agreed_terms_version: d.agreedTermsVersion, pay_by: d.payBy && deadline(d.payBy) },
});

const oneChange = (b: object) => Object.values(b).some((x) => x !== undefined);
const rentAndDate = { annual_rent: moneyIn.optional(), move_in_on: day.optional().describe('From tomorrow to 180 days ahead') };
const changeBody = z.strictObject({ ...rentAndDate, caution_deposit: z.union([z.literal(0).transform(() => naira(0)), moneyIn]).optional() }).refine(oneChange, 'change at least one thing');
const proposalBody = z.strictObject(rentAndDate).refine(oneChange, 'change at least one thing');
const wanted = (b: z.output<typeof changeBody>): Wanted => ({ annualRent: b.annual_rent, cautionDeposit: b.caution_deposit, moveInOn: b.move_in_on });

export const registerTermsRoutes = (app: App, { ctx, terms }: Services): void => {
  app.get('/v1/deals/:id/terms/:version', {
    config: { access: everyRole, allowSuspended: true },
    schema: { summary: 'One version of the terms, as I may see it', description: 'The link to the agreement works for 15 minutes.', params: versionParam, response: { 200: termsPage } },
  }, async (req, reply) => {
    const actor = userOf(req);
    const { deal, terms: t } = await terms.read(actor, req.params.id, req.params.version, req.session!.accountStatus);
    const isLandlord = actor.role === 'landlord';
    const [minimum, ready, url] = await Promise.all([
      isLandlord ? ctx.ports.listings.privateMinimumFor(actor, deal.listingId) : null, isLandlord ? ctx.ports.payoutAccounts.hasActive(actor.id) : false,
      t.agreementDocKey ? ctx.storage.presignGet({ bucket: 'private', key: t.agreementDocKey, ttlSeconds: LINK_MINUTES * 60 }) : null,
    ]);
    reply.header('cache-control', 'no-store');
    return pageFor(actor.role, {
      ...toMoney(actor.role, t, minimum), tenancy_start: t.tenancyStart!, tenancy_end: t.tenancyEnd!, landlord_approved_at: t.landlordApprovedAt?.toISOString() ?? null, renter_agreed_at: t.renterAgreedAt?.toISOString() ?? null,
      current: deal.currentTermsVersion === t.version, agreement: url ? { url, expires_at: addMinutes(ctx.clock.now(), LINK_MINUTES).toISOString() } : null, payout_account_ready: ready,
    });
  });

  app.put('/v1/deals/:id/terms', {
    config: { access: everyRole, rateLimit: 'bids' },
    schema: { summary: 'Change the terms (landlord)', description: 'Writes a new version; anything left out stays as it was. Before approval the deal goes back to negotiating. After it, the renter must agree again. Needs If-Match with the deal’s version. Not possible once a payment is in progress.', params: uuidParam, body: changeBody, response: { 200: termsState } },
  }, async (req) => {
    const actor = userOf(req);
    const expected = requireIfMatch(req);
    return ctx.db.tx(async (tx) => toState(await terms.change(tx, actor, req.params.id, wanted(req.body), expected)));
  });

  app.post('/v1/deals/:id/terms/proposals', {
    config: { access: everyRole, idempotent: true, rateLimit: 'bids' },
    schema: { summary: 'Propose other terms (renter)', description: 'Rent and move-in date only. The terms in force can still be paid while the landlord decides. Replaces an earlier proposal.', params: uuidParam, body: proposalBody, response: { 201: termsState } },
  }, async (req, reply) => {
    const actor = userOf(req);
    return idempotent(ctx.idempotency, req, reply, async (tx) => ({ status: 201, body: toState(await terms.propose(tx, actor, req.params.id, wanted(req.body), optionalIfMatch(req))) }));
  });

  const ANSWERS: Record<'approve' | 'reject' | 'agree' | 'decline', { summary: string; description: string }> = {
    approve: { summary: 'Approve these terms (landlord only)', description: 'Holds the home for this renter, who then has 36 hours to pay. Also accepts what a renter proposed.' },
    reject: { summary: 'Turn these terms down (landlord)', description: 'A renter’s proposal is dropped and the terms in force stay. The first terms go back to negotiating.' },
    agree: { summary: 'Agree to these terms (renter)', description: 'Only the version in force can be agreed to, and only agreed terms can be paid.' },
    decline: { summary: 'Decline changed terms (renter)', description: 'The version before them is in force again.' },
  };
  for (const answer of Object.keys(ANSWERS) as (keyof typeof ANSWERS)[]) {
    app.post(`/v1/deals/:id/terms/:version/${answer}`, {
      config: { access: everyRole, idempotent: true },
      schema: { ...ANSWERS[answer], params: versionParam, body: empty, response: { 200: termsState } },
    }, async (req, reply) => {
      const actor = userOf(req);
      return idempotent(ctx.idempotency, req, reply, async (tx: Tx) => ({ status: 200, body: toState(await terms[answer](tx, actor, req.params.id, req.params.version, optionalIfMatch(req))) }));
    });
  }
};

import { and, asc, eq, inArray, like, or } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DealView, Role, TermsView, Uuid } from '../../../contracts/index.js';
import { schema } from '../../../platform/db/index.js';
import { fail } from '../../../platform/errors/index.js';
import { actorOf } from '../../../platform/http/request.js';
import { kobo, toWire, wireMoney } from '../../../platform/money/index.js';
import { deadline } from '../../../platform/time/index.js';
import { variantKey } from '../../../platform/uploads/index.js';
import { defineView } from '../../../policies/serializer.js';
import type { Services } from '../services.js';
import { isLead, isUndecided, type Case, type CaseParty, type Decision, type Staff, type User } from '../store.js';

const { caseMessages: msg, caseEvidence: ev, caseEvidenceFiles: f, evidenceRequests: er, auditLog } = schema;
export const userOf = (req: FastifyRequest): User => { const a = actorOf(req); if (a.type !== 'user') throw fail('ROLE_NOT_ALLOWED'); return a; };
export const staffOf = (req: FastifyRequest): Staff => { const a = actorOf(req); if (a.type !== 'staff') throw fail('ROLE_NOT_ALLOWED'); return a; };
const when = z.iso.datetime();
export const moment = z.object({ at: when, display_lagos: z.string() });
const iso = (d: Date | null): string | null => d?.toISOString() ?? null;
const at = (d: Date | null): z.infer<typeof moment> | null => d && deadline(d);
export const kindView = z.enum(['listing_mismatch', 'landlord_backed_out', 'move_in_unconfirmed', 'cancellation', 'payment', 'security', 'other']);
export const statusView = z.enum(['awaiting_reply', 'evidence_requested', 'ready_to_decide', 'decided', 'review_requested', 'review_decided', 'closed']);
export const outcomeView = z.enum(['release', 'refund', 'not_upheld']);
const who = z.enum(['renter', 'landlord', 'agent', 'subject', 'staff', 'system']);

/** What writes return. It holds nothing anyone typed and no link, because idempotency keeps a copy of the answer. */
export const caseState = z.object({ id: z.uuid(), reference: z.string(), deal_id: z.uuid().nullable(), kind: kindView, status: statusView, reply_by: moment.nullable(), created_at: when }).meta({ id: 'CaseState' });
export const toState = (r: Case): z.infer<typeof caseState> => ({
  id: r.id, reference: r.reference!, deal_id: r.dealId, kind: r.kind as 'other', status: r.status as 'closed', reply_by: r.status === 'awaiting_reply' ? at(r.replyDue) : null, created_at: r.createdAt!.toISOString(),
});
export const opsState = caseState.extend({ assignee_id: z.uuid().nullable(), decide_by: moment, clock_paused: z.boolean() }).meta({ id: 'CaseStateForStaff' });
export const toOpsState = (r: Case): z.infer<typeof opsState> => ({ ...toState(r), assignee_id: r.assigneeId, decide_by: deadline(r.decideBy!), clock_paused: r.clockPausedAt !== null });
export const decisionState = z.object({
  id: z.uuid(), stage: z.enum(['decision', 'review']), outcome: outcomeView, approval: z.enum(['not_required', 'pending', 'approved', 'rejected']), on_hold_until: moment.nullable(), case: opsState,
}).meta({ id: 'CaseDecisionState' });
export const toDecisionState = ({ row, decision: x }: { row: Case; decision: Decision }): z.infer<typeof decisionState> => ({
  id: x.id, stage: x.kind as 'review', outcome: x.outcome as 'refund', approval: x.approvalStatus as 'pending', on_hold_until: at(x.holdUntil), case: toOpsState(row),
});

const fileView = z.object({ media_id: z.uuid(), caption: z.string().nullable(), content_type: z.string(), status: z.enum(['processing', 'ready', 'rejected']), url: z.string().nullable().describe('Works for 5 minutes. Null until the file has passed its checks') });
const evidenceView = z.object({ id: z.uuid(), from: who, note: z.string().nullable(), files: z.array(fileView), created_at: when });
const messageView = z.object({ id: z.uuid(), from: who, body: z.string(), created_at: when });
const requestView = z.object({ id: z.uuid(), what: z.string(), due_at: moment, state: z.enum(['open', 'answered', 'lapsed']) });
/** From the version published when the renter agreed (FR-4.7). No address, no pin, no private minimum: the fields are named one by one. */
const snapshot = z.object({
  title: z.string(), description: z.string().nullable(), bedrooms: z.int().nullable(), bathrooms: z.int().nullable(), features: z.array(z.string()), annual_rent: z.int(), caution_deposit: z.int().nullable(), available_from: z.string().nullable(),
  area: z.object({ name: z.string() }).nullable(), photos: z.array(z.object({ key: z.string(), room_label: z.string().nullable() })),
});
const listingView = z.object({
  listing_id: z.uuid(), version: z.int(), title: z.string(), description: z.string().nullable(), bedrooms: z.int().nullable(), bathrooms: z.int().nullable(), features: z.array(z.string()), annual_rent: wireMoney, caution_deposit: wireMoney.nullable(),
  available_from: z.string().nullable(), area_name: z.string().nullable(), photos: z.array(z.object({ room_label: z.string().nullable(), url: z.string() })),
}).meta({ id: 'AdvertisedHome' });

export const partyView = z.object({
  ...caseState.shape, raised_by: z.enum(['renter', 'landlord', 'agent', 'system']), my_reply: z.enum(['not_needed', 'waiting', 'sent']), evidence: z.array(evidenceView), messages: z.array(messageView), requests_to_me: z.array(requestView),
  decision: z.object({ outcome: outcomeView, reason: z.string(), decided_at: when }).nullable(), review: z.object({ outcome: outcomeView, reason: z.string(), decided_at: when }).nullable(),
  review_until: moment.nullable().describe('Ask for a review before this. Null when I can’t, or already have'), agreed_terms_version: z.int().nullable(), listing: listingView.nullable().describe('The home as it was advertised when the renter agreed'),
}).meta({ id: 'Case' });
type PartyModel = z.infer<typeof partyView>;
const allOf = Object.keys(partyView.shape) as (keyof PartyModel)[];
const forParty = defineView<PartyModel>()({ renter: allOf, landlord: allOf, agent: allOf });

const lineView = z.object({ code: z.string(), label: z.string(), amount: wireMoney, payer: z.string(), recipient: z.string() });
export const staffView = z.object({
  ...opsState.shape, raised_by: z.enum(['renter', 'landlord', 'agent', 'system']), security_reason: z.enum(['not_me', 'number_change_review', 'payout_account_stopped']).nullable(), priority: z.boolean(), close_reason: z.string().nullable(), held: wireMoney.describe('What the partner holds for this deal now'),
  can_decide: z.boolean(), cannot_decide_because: z.enum(['no_decision_needed', 'not_ready', 'awaiting_approval', 'on_hold', 'you_decided', 'you_approved', 'not_assigned']).nullable(), outcomes: z.array(outcomeView),
  parties: z.array(z.object({ user_id: z.uuid(), role: who, name: z.string(), replied_at: when.nullable(), must_reply: z.boolean(), review_reason: z.string().nullable(), review_requested_at: when.nullable() })),
  deal: z.object({ id: z.uuid(), reference: z.string(), status: z.string(), move_in_on: z.string().nullable(), renter_confirmed_at: when.nullable(), landlord_confirmed_at: when.nullable() }).nullable(),
  evidence: z.array(evidenceView.extend({ author_id: z.uuid() })), messages: z.array(messageView.extend({ sender_id: z.uuid().nullable() })), evidence_requests: z.array(requestView.extend({ user_id: z.uuid() })),
  decisions: z.array(z.object({ id: z.uuid(), stage: z.enum(['decision', 'review']), outcome: outcomeView, reason: z.string(), decided_by: z.uuid(), approval: z.enum(['not_required', 'pending', 'approved', 'rejected']), approved_by: z.uuid().nullable(), approval_reason: z.string().nullable(), created_at: when, on_hold_until: moment.nullable(), carried_out_at: when.nullable() })),
  history: z.array(z.object({ at: when, action: z.string(), by: z.string(), reason: z.string().nullable() })),
  terms: z.object({ version: z.int(), agreed_at: when.nullable(), lines: z.array(lineView), renter_total: wireMoney, landlord_net: wireMoney, agent_net: wireMoney, kribb_total: wireMoney }).nullable(), listing: listingView.nullable(),
  chat: z.array(z.object({ id: z.uuid(), from: who, kind: z.string(), text: z.string().nullable(), created_at: when })).nullable().describe('The deal’s messages as they were typed. Only for the assigned reviewer and case leads'),
}).meta({ id: 'CaseForStaff' });
export type StaffModel = z.infer<typeof staffView>;
const forStaff = defineView<StaffModel>()({ staff: Object.keys(staffView.shape) as (keyof StaffModel)[] });

/** Puts a case together for one viewer. The caller has authorised them. */
export const createViews = (s: Services) => {
  const { ctx, store } = s;
  const db = ctx.db.primary;
  const roleOf = (people: CaseParty[], id: Uuid | null) => (people.find((x) => x.userId === id)?.role ?? 'subject') as Role | 'subject';

  const evidence = async (caseId: Uuid, people: CaseParty[]) => {
    const rows = await db.select().from(ev).where(eq(ev.caseId, caseId)).orderBy(asc(ev.id));
    const files = rows.length === 0 ? [] : await db.select().from(f).where(inArray(f.evidenceId, rows.map((r) => r.id))).orderBy(asc(f.position));
    const states = await ctx.uploads.states(files.map((x) => x.mediaId));
    const shown = await Promise.all(files.map(async (x) => {
      const { status = 'processing', contentType = '' } = states.get(x.mediaId) ?? {};
      return { evidenceId: x.evidenceId, view: { media_id: x.mediaId, caption: x.caption, content_type: contentType, status: status === 'requested' ? ('processing' as const) : status, url: status === 'ready' ? await ctx.uploads.readUrl(x.mediaId) : null } };
    }));
    return rows.map((r) => ({ id: r.id, author_id: r.authorId!, from: roleOf(people, r.authorId), note: r.note, files: shown.filter((x) => x.evidenceId === r.id).map((x) => x.view), created_at: r.createdAt!.toISOString() }));
  };
  const messages = async (caseId: Uuid, people: CaseParty[]) => (await db.select().from(msg).where(eq(msg.caseId, caseId)).orderBy(asc(msg.id))).map((m) => ({
    id: m.id, sender_id: m.senderId, from: m.senderType === 'user' ? roleOf(people, m.senderId) : (m.senderType as 'staff' | 'system'), body: m.body, created_at: m.createdAt.toISOString(),
  }));
  const requests = async (caseId: Uuid) => (await db.select().from(er).where(eq(er.caseId, caseId)).orderBy(asc(er.id))).map((r) => ({ id: r.id, user_id: r.targetUser!, what: r.what!, due_at: deadline(r.dueAt!), state: r.answeredAt ? ('answered' as const) : r.lapsedAt ? ('lapsed' as const) : ('open' as const) }));
  const advertised = async (deal: DealView | null, terms: TermsView | null): Promise<z.infer<typeof listingView> | null> => {
    const found = deal && terms?.renterAgreedAt ? await ctx.ports.listings.publishedVersion(deal.listingId, terms.renterAgreedAt) : null;
    if (!found) return null;
    const { area, photos, annual_rent, caution_deposit, ...x } = snapshot.parse(found.snapshot);
    const base = ctx.env.PUBLIC_MEDIA_URL?.replace(/\/$/, '') ?? '';
    return {
      ...x, listing_id: deal!.listingId, version: found.version, annual_rent: toWire(kobo(annual_rent)), caution_deposit: caution_deposit === null ? null : toWire(kobo(caution_deposit)), area_name: area?.name ?? null,
      photos: photos.map((p) => ({ room_label: p.room_label, url: `${base}/${variantKey(p.key, 1600)}` })),
    };
  };
  const context = async (row: Case) => {
    const [people, deal, made] = await Promise.all([store.parties(row.id), row.dealId ? ctx.ports.deals.get(row.dealId) : null, store.decisions(row.id)]);
    const terms = deal ? await ctx.ports.terms.agreed(deal.id) : null;
    return { people, deal, made, terms, listing: await advertised(deal, terms) };
  };

  /** Staff are never named, and a decision that isn't final isn't mentioned. */
  const party = async (actor: User, row: Case): Promise<PartyModel> => {
    const { people, made, terms, listing } = await context(row);
    const me = people.find((x) => x.userId === actor.id);
    const final = (stage: string) => { const d = made.find((x) => x.kind === stage && ['approved', 'not_required'].includes(x.approvalStatus)); return d ? { outcome: d.outcome as 'refund', reason: d.reason, decided_at: (stage === 'decision' ? row.decidedAt! : row.closedAt!).toISOString() } : null; };
    const until = row.reviewUntil && row.decidedAt ? await ctx.windows.effectiveDeadline(row.reviewUntil, { from: row.decidedAt }) : null;
    const mayAsk = until !== null && ['decided', 'review_requested'].includes(row.status) && ctx.clock.now() < until && me?.reviewRequestedAt === null;
    return forParty(actor.role, {
      ...toState(row), raised_by: (row.raisedRole ?? 'system') as Role, my_reply: me?.repliedAt ? 'sent' : me?.mustReply && isUndecided(row) ? 'waiting' : 'not_needed',
      evidence: (await evidence(row.id, people)).map(({ author_id: _, ...x }) => x), messages: (await messages(row.id, people)).map(({ sender_id: _, ...x }) => x),
      requests_to_me: (await requests(row.id)).filter((x) => x.user_id === actor.id).map(({ user_id: _, ...x }) => x),
      decision: final('decision'), review: final('review'), review_until: mayAsk ? deadline(until) : null, agreed_terms_version: terms?.version ?? null, listing,
    });
  };

  const history = async (row: Case): Promise<StaffModel['history']> => (await db.select().from(auditLog).where(or(
    and(eq(auditLog.entity, 'case'), eq(auditLog.entityId, row.id), like(auditLog.action, 'case.%')),
    row.dealId ? and(eq(auditLog.entity, 'deal'), eq(auditLog.entityId, row.dealId), or(like(auditLog.action, 'deal.%'), like(auditLog.action, 'move\\_in.%'))) : undefined,
  )).orderBy(asc(auditLog.id)).limit(500)).map((x) => ({ at: x.at!.toISOString(), action: x.action!, by: x.actorType!, reason: x.reason }));
  /** Opening the page shows private files, so what was opened is written down as well as that the case was. */
  const staff = async (actor: Staff, row: Case, ip?: string): Promise<StaffModel> => {
    const mine = isLead(actor) || row.assigneeId === actor.id;
    const { people, deal, made, terms, listing } = await context(row);
    const [shown, said, asked, past] = await Promise.all([evidence(row.id, people), messages(row.id, people), requests(row.id), history(row)]);
    const opened = shown.flatMap((x) => x.files).filter((x) => x.url).map((x) => x.media_id);
    if (opened.length > 0 || (mine && deal)) await ctx.db.tx((tx) => ctx.audit(tx, { actor, action: 'viewed:case.evidence', entity: { type: 'case', id: row.id }, evidence: { files: opened, chat: mine && deal !== null }, ip }));
    const [chat, names, held] = await Promise.all([mine && deal ? ctx.ports.deals.messagesForCase(deal.id) : null, Promise.all(people.map((x) => ctx.ports.identity.getUser(x.userId))), deal ? ctx.ports.payments.heldForDeal(deal.id) : kobo(0)]);
    const why = s.decisions.blocked(actor, row, made);
    return forStaff('staff', {
      ...toOpsState(row), raised_by: (row.raisedRole ?? 'system') as Role, security_reason: row.securityReason as 'not_me' | null, priority: row.priority, close_reason: row.closeReason, held: toWire(held),
      can_decide: why === null, cannot_decide_because: why, outcomes: deal ? s.decisions.outcomesFor(row, deal) : [],
      parties: people.map((x, i) => ({ user_id: x.userId, role: x.role as Role, name: names[i] ? `${names[i].firstName} ${names[i].lastName}` : '', replied_at: iso(x.repliedAt), must_reply: x.mustReply, review_reason: x.reviewReason, review_requested_at: iso(x.reviewRequestedAt) })),
      deal: deal && { id: deal.id, reference: deal.reference, status: deal.status, move_in_on: deal.moveInOn, renter_confirmed_at: iso(deal.renterConfirmedAt), landlord_confirmed_at: iso(deal.landlordConfirmedAt) },
      evidence: shown, messages: said, evidence_requests: asked, history: past, listing,
      decisions: made.map((x) => ({ id: x.id, stage: x.kind as 'review', outcome: x.outcome as 'refund', reason: x.reason, decided_by: x.decidedBy, approval: x.approvalStatus as 'pending', approved_by: x.approvedBy, approval_reason: x.approvalReason, created_at: x.createdAt!.toISOString(), on_hold_until: at(x.holdUntil), carried_out_at: iso(x.carriedOutAt) })),
      terms: terms && { version: terms.version, agreed_at: iso(terms.renterAgreedAt ?? null), lines: terms.lines.map((l) => ({ code: l.code, label: l.label, amount: toWire(l.amount), payer: l.payer, recipient: l.recipient })), renter_total: toWire(terms.renterTotal), landlord_net: toWire(terms.landlordNet), agent_net: toWire(terms.agentNet), kribb_total: toWire(terms.kribbTotal) },
      chat: chat && chat.map((m) => ({ id: m.id, from: m.senderId ? roleOf(people, m.senderId) : ('system' as const), kind: m.kind, text: m.text, created_at: m.createdAt.toISOString() })),
    });
  };
  return { party, staff };
};

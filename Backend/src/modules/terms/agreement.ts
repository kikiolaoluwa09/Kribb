import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import type { DealView, TermsView, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { errorFields } from '../../platform/logger/index.js';
import { displayNaira } from '../../platform/money/index.js';
import { renderPdf, type PdfData } from '../../platform/pdf/index.js';
import { addMinutes, displayLagosDay, lagosDate } from '../../platform/time/index.js';
import { amountOf } from './fee-engine.js';
import { toView, type Store, type Version } from './store.js';

const { termsVersions: v } = schema;
const longDay = (day: string) => `${displayLagosDay(day)} ${day.slice(0, 4)}`;
const percent = (bps: number) => `${bps / 100}% of the annual rent`;

/**
 * The tenancy agreement for one version. Everyone in the deal can open it, so it holds only what all of them may see at
 * this point: no exact address (R10), no full names, no landlord fee and nothing about a private minimum (R9). See G-98.
 */
export const createAgreements = (ctx: AppContext, store: Store) => {
  const contents = async (deal: DealView, t: TermsView, createdAt: Date): Promise<PdfData> => {
    const [[home], renter, landlord] = await Promise.all([ctx.ports.listings.summaries([deal.listingId]), ctx.ports.identity.getUser(deal.renterId), ctx.ports.identity.getUser(deal.landlordId)]);
    const name = (u: typeof renter) => (u?.showFirstName ? u.firstName : 'As registered on Kribb');
    return {
      reference: `${deal.reference}, version ${t.version}`, issuedAt: createdAt,
      details: [
        { label: 'Issued', value: longDay(lagosDate(createdAt)) },
        { label: 'Landlord', value: name(landlord) }, { label: 'Renter', value: name(renter) },
        { label: 'Home', value: home?.title ?? '' }, { label: 'Area', value: `${home?.areaName ?? ''}, Lagos` },
        { label: 'Tenancy', value: `${longDay(t.tenancyStart!)} to ${longDay(t.tenancyEnd!)}` },
      ],
      lines: t.lines.filter((l) => l.payer === 'renter').map((l) => ({ label: l.label, amount: l.amount, ...(l.basis.kind === 'bps' ? { note: percent(l.basis.bps) } : {}) })),
      total: { label: 'Renter pays', amount: t.renterTotal },
      paragraphs: [
        { heading: 'Rent', text: `The rent is ${displayNaira(amountOf(t.lines, 'annual_rent'))} for one year, paid once before the tenancy starts.` },
        { heading: 'Caution deposit', text: `The caution deposit is ${displayNaira(amountOf(t.lines, 'caution_deposit'))}. It belongs to the renter and is returned under the terms of this tenancy.` },
        { heading: 'Changes', text: `This is version ${t.version}. Any change makes a new version, which binds nobody until the landlord has approved it and the renter has agreed to it.` },
      ],
    };
  };

  /** Safe to repeat: the same version always goes to the same place, and the key is set once. */
  const prepare = async (dealId: Uuid, version: number): Promise<void> => {
    const [deal, row] = [await ctx.ports.deals.get(dealId), await store.find(dealId, version)];
    if (!deal || !row || row.agreementDocKey) return;
    const key = `agreement/${dealId}/v${version}.pdf`;
    await ctx.storage.write({ bucket: 'private', key, body: await renderPdf('agreement', await contents(deal, toView(row), row.createdAt)), contentType: 'application/pdf' });
    await ctx.db.tx(async (tx) => {
      const now = await ctx.ports.deals.lock(dealId, tx);
      const [saved] = await q(tx).update(v).set({ agreementDocKey: key }).where(and(eq(v.dealId, dealId), eq(v.version, version), isNull(v.agreementDocKey))).returning();
      if (!saved) return;
      await store.audit(tx, { type: 'system', job: 'terms.prepare_agreement' }, 'agreement_ready', saved, saved.status as 'approved', saved.status as 'approved');
      if (waitsForLandlord(now, saved)) await ctx.emit(tx, { type: 'terms.pending_approval', aggregate: 'deal', aggregateId: dealId, dealId, audience: [now.landlordId], payload: { deal_id: dealId, version } });
    });
  };
  const waitsForLandlord = (deal: DealView, row: Version): boolean => row.status === 'pending_landlord'
    && ((deal.status === 'TERMS_PENDING_LANDLORD' && deal.currentTermsVersion === row.version) || (deal.status === 'AWAITING_PAYMENT' && row.proposedBy === 'renter'));

  /** Without its agreement a version can't be approved, so a lost or failed job is picked up again here. */
  const prepareWaiting = async (): Promise<void> => {
    const now = ctx.clock.now();
    const waiting = (minutes: number) => and(isNull(v.agreementDocKey), lte(v.createdAt, addMinutes(now, -minutes)));
    const rows = await ctx.db.primary.select({ dealId: v.dealId, version: v.version }).from(v).where(waiting(2)).orderBy(v.createdAt).limit(100);
    for (const r of rows) await prepare(r.dealId, r.version).catch((e: unknown) => ctx.logger.error('agreement not prepared', { deal_id: r.dealId, ...errorFields(e) }));
    const [late] = await ctx.db.primary.select({ n: sql<number>`count(*)::int` }).from(v).where(waiting(10));
    ctx.telemetry.agreementsWaiting.set(late!.n);
  };
  return { contents, prepare, prepareWaiting };
};
export type Agreements = ReturnType<typeof createAgreements>;

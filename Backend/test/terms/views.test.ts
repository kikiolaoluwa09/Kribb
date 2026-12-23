import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { kobo } from '../../src/platform/money/index.js';
import { useTerms } from '../helpers/terms.js';

const t = useTerms();
const { h, p } = t;
/** A number that can't turn up by accident. */
const MINIMUM = kobo(251_234_500);
const codes = (x: { lines: { code: string }[] }) => x.lines.map((l) => l.code);

describe('who sees what', () => {
  it('[R8][FR-9.9] each person sees their own side, and it adds up', async () => {
    const d = await t.pendingWithAgent();
    const [renter, landlord, agent] = [await t.page(d.dealId, 1, d.renter.token), await t.page(d.dealId, 1, d.owner.token), await t.page(d.dealId, 1, d.agent.token)];
    expect(codes(renter as never)).toEqual(['annual_rent', 'agent_commission', 'renter_service_fee', 'caution_deposit']);
    expect(renter).toMatchObject({ total_to_pay: { amount: 278_800_000, display: '₦2,788,000' }, tenancy_start: '2027-01-15', current: true });
    expect(codes(landlord as never)).toEqual(['annual_rent', 'caution_deposit', 'landlord_fee']);
    expect(landlord).toMatchObject({ you_receive: { display: '₦2,464,000' } });
    expect(codes(agent as never)).toEqual(['agent_commission']);
    expect(agent).toMatchObject({ commission: { display: '₦240,000' } });
    for (const [page, own] of [[renter, 'total_to_pay'], [landlord, 'you_receive'], [agent, 'commission']] as const) {
      expect((page['lines'] as { amount: { amount: number } }[]).reduce((n, l) => n + l.amount.amount, 0)).toBe(page[own].amount);
      expect(['total_to_pay', 'you_receive', 'commission'].filter((k) => k in page)).toEqual([own]);
    }
    // The deal page says the same.
    for (const [token, page] of [[d.renter.token, renter], [d.owner.token, landlord], [d.agent.token, agent]] as const) expect((await t.view(d.dealId, token)).money).toMatchObject({ version: 1, lines: page['lines'] });
  });
  it('[R6] a landlord who pays the commission sees it, and the renter doesn’t', async () => {
    const at = h.clock.now();
    await t.configure('fees.agent_commission_payer', 'landlord');
    const d = await t.pendingWithAgent();
    await t.db().execute(sql`DELETE FROM ops.config_values WHERE key = 'fees.agent_commission_payer' AND effective_from = ${at.toISOString()}::timestamptz`);
    await h.ctx.config.refresh();
    expect(codes(await t.page(d.dealId, 1, d.renter.token) as never)).not.toContain('agent_commission');
    expect(await t.page(d.dealId, 1, d.owner.token)).toMatchObject({ you_receive: { amount: 222_400_000 }, lines: expect.arrayContaining([expect.objectContaining({ code: 'agent_commission', amount: expect.objectContaining({ amount: -24_000_000 }) })]) });
    expect(await t.page(d.dealId, 1, d.agent.token)).toMatchObject({ commission: { amount: 24_000_000 }, lines: [{ amount: { amount: 24_000_000 } }] });
  });
  it('[R8][ERR NOT_A_PARTY] the agreement is a private PDF behind a 15-minute link', async () => {
    const d = await t.pending();
    const page = await t.page(d.dealId, 1, d.renter.token);
    expect(page['agreement'].url).toBe(`https://storage.fake/agreement/${d.dealId}/v1.pdf?ttl=900`);
    expect(page['agreement'].expires_at).toBe(new Date(h.clock.now().getTime() + 900_000).toISOString());
    expect(h.storage.objects.get(`agreement/${d.dealId}/v1.pdf`)!.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await p.get(`/v1/deals/${d.dealId}/terms/1`, (await t.user('landlord')).token)).code).toBe('NOT_A_PARTY');
    expect((await p.get(`/v1/deals/${d.dealId}/terms/2`, d.renter.token)).code).toBe('NOT_FOUND');
  });
  it('[R10] the agreement has no address, no contact details, no surname and no landlord fee', async () => {
    const d = await t.pendingWithAgent();
    const [deal, terms] = [(await h.ctx.ports.deals.get(d.dealId))!, (await h.ctx.ports.terms.get(d.dealId, 1))!];
    const doc = await t.terms().agreements.contents(deal, terms, h.clock.now());
    expect(doc.lines.map((l) => l.label)).toEqual(['Annual rent', 'Agent commission', 'Kribb service fee', 'Caution deposit']);
    expect(doc.total!.amount).toBe(278_800_000);
    expect(JSON.stringify(doc)).not.toMatch(/Admiralty|\+?234|080|Person|landlord fee|36,000/i);
  });
  it('[R9] the private minimum reaches its landlord and nobody and nothing else', async () => {
    const d = await t.agreed(t.pendingWithAgent({ privateMinimum: MINIMUM }));
    await t.ok(t.propose(d, { annual_rent: 230_000_000 }));
    await t.ok(t.change(d, { annual_rent: 245_000_000 }));
    await t.ready(d.dealId, 3);
    expect((await t.page(d.dealId, 3, d.owner.token))['below_private_minimum']).toMatchObject({ amount: 6_234_500 });
    expect((await t.view(d.dealId, d.owner.token)).money.below_private_minimum).toMatchObject({ amount: 6_234_500 });
    const [deal, terms] = [(await h.ctx.ports.deals.get(d.dealId))!, (await h.ctx.ports.terms.get(d.dealId, 3))!];
    const rows = async (table: string) => (await t.db().execute(sql.raw(`SELECT row_to_json(x)::text AS j FROM ${table} x`))).rows.map((r) => (r as { j: string }).j).join('\n');
    const seen = [
      ...(await Promise.all([d.renter.token, d.agent.token].flatMap((token) => [t.view(d.dealId, token), t.page(d.dealId, 1, token), t.page(d.dealId, 2, token), t.page(d.dealId, 3, token)]))).map((x) => JSON.stringify(x)),
      JSON.stringify(await t.terms().agreements.contents(deal, terms, h.clock.now())), JSON.stringify(terms),
      ...(await Promise.all(['core.terms_versions', 'core.deal_messages', 'ops.domain_events', 'ops.audit_log', 'ops.idempotency_keys'].map(rows))),
    ];
    for (const text of seen) { expect(text).not.toMatch(/minimum/i); expect(text).not.toMatch(/251234500|6234500|2,512,345|62,345/); }
  });
});

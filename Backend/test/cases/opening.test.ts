import { describe, expect, it } from 'vitest';
import { useCases } from '../helpers/cases.js';

const c = useCases();
const { h, p, ok } = c;
const funded = () => c.funded(c.directPayable());

describe('raising a case', () => {
  it.each(['renter', 'owner', 'agent'] as const)('[FR-14.1][T16] the %s can raise one on a paid deal, and the money stops there', async (who) => {
    const r = await c.funded(c.withAgentPayable());
    const made = await ok(c.raise(r, r[who]));
    expect(made).toMatchObject({ deal_id: r.dealId, kind: 'listing_mismatch', status: 'awaiting_reply', reference: expect.stringMatching(/^KRB-C-\d{4,}$/) });
    expect(await c.status(r.dealId)).toBe('DISPUTED');
    expect(await c.row(made.id)).toMatchObject({ heldAmount: 278_800_000, raisedBy: r[who]!.id });
    expect((await c.events('case.opened', made.id))[0]!.payload).toEqual({ case_id: made.id, deal_id: r.dealId, kind: 'listing_mismatch' });
    const others = [r.renter, r.owner, r.agent!].filter((u) => u.id !== r[who]!.id).map((u) => u.id).sort();
    expect([...(await c.events('case.reply_due', made.id))[0]!.audience].sort()).toEqual(others);
    expect((await c.audits(made.id)).map((a) => a.action)).toContain('case.opened');
  });
  it('[FR-14.1][ERR CASE_OPEN] a deal has one open case', async () => {
    const d = await c.disputed();
    const again = await c.raise(d.r, d.r.owner);
    expect([again.status, again.code, again.body.error.details.case_id]).toEqual([409, 'CASE_OPEN', d.id]);
    expect(await c.onDeal(d.r.dealId)).toHaveLength(1);
  });
  it('[FR-14.1][ERR STATE_CHANGED] only a paid deal that hasn’t been released can have one', async () => {
    const unpaid = await c.directPayable();
    expect((await c.raise(unpaid)).code).toBe('STATE_CHANGED');
    const settled = await c.settledDeal(c.directPayable());
    expect((await c.raise(settled)).code).toBe('STATE_CHANGED');
    expect(await c.onDeal(settled.dealId)).toHaveLength(0);
  });
  it('[T16] nobody raises a security or cancellation case by hand', async () => {
    const r = await funded();
    for (const kind of ['security', 'cancellation']) expect((await c.raise(r, r.renter, { kind })).code).toBe('VALIDATION_FAILED');
  });
  it('[AT Case pauses release][R3][E10][ERR CASE_OPEN] the renter confirmed, the landlord raises a case, and the money stays', async () => {
    const r = await c.due(c.directPayable());
    await ok(c.confirm(r, 'renter'));
    await ok(c.raise(r, r.owner));
    const confirm = await c.confirm(r, 'owner');
    expect([confirm.status, confirm.code]).toEqual([409, 'CASE_OPEN']);
    await expect(h.ctx.db.tx((tx) => h.ctx.ports.settlement.evaluateRelease(r.dealId, { kind: 'confirmation' }, tx))).resolves.not.toBe('released');
    await c.drain();
    expect([await c.status(r.dealId), await c.held(r.dealId), await c.transfers(r.dealId)]).toEqual(['DISPUTED', 250_000_000, []]);
  });
});

describe('the system’s own cases', () => {
  it('[FR-12.3][T19][E9] on day 4 a case opens and the deal stays where it is', async () => {
    const d = await c.unconfirmed('renter');
    expect(await c.status(d.r.dealId)).toBe('AWAITING_MOVE_IN_CONFIRMATION');
    expect(await c.row(d.id)).toMatchObject({ kind: 'move_in_unconfirmed', raisedRole: null, raisedBy: null, status: 'awaiting_reply' });
    expect((await c.page(d.id, d.r.owner)).my_reply).toBe('waiting');
  });
  it('[AT No timer release][R4][E9] one confirmation and 30 days later nothing has moved, and a case is waiting', async () => {
    const d = await c.unconfirmed('renter');
    const before = c.moves().length;
    for (let day = 0; day < 30; day++) { h.clock.advance(86_400_000); await c.s().due.remind(); await c.jobs(); await c.s().jobs.resume(); await c.drain(); }
    expect(c.moves(before)).toEqual([]);
    expect([await c.held(d.r.dealId), (await c.row(d.id)).status, (await c.decisions(d.id)).length]).toEqual([250_000_000, 'ready_to_decide', 0]);
  });
  it('[FR-12.3][R3] the missing confirmation closes it and releases, if nobody has said anything', async () => {
    const d = await c.unconfirmed('renter');
    await ok(c.confirm(d.r, 'owner'));
    expect(await c.row(d.id)).toMatchObject({ status: 'closed', closeReason: 'both_confirmed' });
    expect(await c.status(d.r.dealId)).not.toBe('AWAITING_MOVE_IN_CONFIRMATION');
    await c.drain(); await c.bankPays();
    expect(await c.status(d.r.dealId)).toBe('SETTLED');
    expect((await c.audits(d.id)).at(-1)).toMatchObject({ action: 'case.closed', actorType: 'system', reason: 'both_confirmed' });
  });
  it('[FR-12.3] once someone has written in it, a person has to look, then closing it releases', async () => {
    const d = await c.unconfirmed('renter');
    await ok(c.say(d.id, d.r.renter, 'The water is off.'));
    const close = () => p.post(`/v1/ops/cases/${d.id}/close`, { reason: 'Both are happy now.' }, d.ngozi.token);
    expect((await close()).code).toBe('STATE_CHANGED'); // one confirmation is missing
    await ok(c.confirm(d.r, 'owner'));
    expect([await c.status(d.r.dealId), (await c.row(d.id)).status]).toEqual(['AWAITING_MOVE_IN_CONFIRMATION', 'awaiting_reply']);
    await ok(close());
    await c.drain(); await c.bankPays();
    expect(await c.status(d.r.dealId)).toBe('SETTLED');
  });
  it('[FR-14.1] news about a deal that already has a case goes into that case', async () => {
    const d = await c.disputed();
    const id = await h.ctx.db.tx((tx) => h.ctx.ports.cases.open({ kind: 'payment', dealId: d.r.dealId, raisedBy: { type: 'system', job: 'test' }, note: 'The bank disputes the card payment.' }, tx));
    expect(id).toBe(d.id);
    expect(((await c.page(d.id, d.r.renter)).messages as object[]).at(-1)).toMatchObject({ from: 'system', body: 'The bank disputes the card payment.' });
  });
});

describe('replies and evidence', () => {
  it('[FR-14.2] when everyone else has replied it can be decided', async () => {
    const r = await c.funded(c.withAgentPayable());
    const { id } = await ok(c.raise(r));
    expect((await c.page(id, r.renter)).my_reply).toBe('not_needed');
    await ok(c.say(id, r.owner));
    expect((await c.row(id)).status).toBe('awaiting_reply');
    await ok(c.evidence(id, r.agent!));
    expect((await c.row(id)).status).toBe('ready_to_decide');
    expect((await c.page(id, r.owner)).my_reply).toBe('sent');
  });
  it('[FR-14.2] files carry captions, everyone in the deal sees them, and links last 5 minutes', async () => {
    const d = await c.disputed();
    const media = await c.file(d.id, d.r.renter);
    await ok(c.evidence(d.id, d.r.renter, { files: [{ media_id: media, caption: 'The kitchen' }] }));
    const waiting = (await c.page(d.id, d.r.owner)).evidence[0].files[0];
    expect(waiting).toMatchObject({ caption: 'The kitchen', status: 'processing', url: null });
    await c.scanned();
    const seen = (await c.page(d.id, d.r.owner)).evidence[0];
    expect(seen).toMatchObject({ from: 'renter', files: [{ status: 'ready', url: expect.any(String) }] });
    expect(JSON.stringify(seen)).not.toContain(d.r.renter.id);
  });
  it('[FR-14.2][ERR VALIDATION_FAILED] 10 files, 20 MB each, and only pictures and PDFs', async () => {
    const d = await c.disputed();
    const url = (body: object) => p.post(`/v1/cases/${d.id}/evidence/upload-url`, { content_type: 'image/png', size: 10, ...body }, d.r.renter.token);
    expect((await url({ size: 20 * 1024 * 1024 })).status).toBe(201);
    expect((await url({ size: 20 * 1024 * 1024 + 1 })).code).toBe('VALIDATION_FAILED');
    expect((await url({ content_type: 'video/mp4' })).code).toBe('VALIDATION_FAILED');
    const files = Array.from({ length: 11 }, () => ({ media_id: crypto.randomUUID() }));
    expect((await c.evidence(d.id, d.r.renter, { files })).code).toBe('VALIDATION_FAILED');
    expect((await c.evidence(d.id, d.r.renter, {})).code).toBe('VALIDATION_FAILED');
  });
  it('[FR-14.2][R20] nobody can hand in someone else’s file, or the same one twice', async () => {
    const d = await c.disputed();
    const media = await c.file(d.id, d.r.renter);
    expect((await c.evidence(d.id, d.r.owner, { files: [{ media_id: media }] })).status).toBeGreaterThanOrEqual(400);
    await ok(c.evidence(d.id, d.r.renter, { files: [{ media_id: media }] }));
    expect((await c.evidence(d.id, d.r.renter, { files: [{ media_id: media }] })).code).toBe('VALIDATION_FAILED');
  });
  it('[FR-14.2][ERR STATE_CHANGED] a decided case takes no more', async () => {
    const d = await c.decided(c.ready(c.disputed()), 'refund');
    expect((await c.evidence(d.id, d.r.renter)).code).toBe('STATE_CHANGED');
    expect((await c.say(d.id, d.r.renter)).code).toBe('STATE_CHANGED');
  });
  it('[FR-4.7][R9][R10] the case shows the home as advertised, without what the renter or agent may not see', async () => {
    const d = await c.disputed();
    const page = await c.page(d.id, d.r.renter);
    expect(page.listing).toMatchObject({ version: expect.any(Number), annual_rent: { amount: 240_000_000 } });
    for (const body of [page, await c.desk(d.id, d.ngozi)]) {
      const text = JSON.stringify(body).toLowerCase();
      for (const secret of ['minimum', 'address', '"pin"', 'public_pin', 'phone']) expect(text, secret).not.toContain(secret);
    }
  });
});

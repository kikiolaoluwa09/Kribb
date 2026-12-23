import type { Uuid } from '../../src/contracts/index.js';
import { newId } from '../../src/platform/ids.js';
import { contractTests } from '../helpers/contract.js';
import { DAYS } from '../clock.js';
import { WHY, useCases, type Dispute, type User } from '../helpers/cases.js';

const c = useCases();
const { h, ok } = c;
const token = async (role: 'renter' | 'landlord' | 'agent') => (await c.user(role)).token;
const finance = async () => (await c.finance()).token;
const party = (d: Dispute, more = '') => `/v1/cases/${d.id}${more}`;
const ops = (d: { id: Uuid }, more = '') => `/v1/ops/cases/${d.id}${more}`;

// ── The people in the deal ────────────────────────────────────
const raise = { kind: 'other', description: 'The gate code does not work.' };
const deal = async () => { const r = await c.funded(c.directPayable()); return { r, url: `/v1/deals/${r.dealId}/cases` }; };
contractTests(h, 'POST /v1/deals/{id}/cases', {
  tags: '[FR-14.1][T16]', method: 'POST', idempotent: { otherBody: { ...raise, kind: 'payment' } },
  happy: async () => { const { r, url } = await deal(); return { url, body: raise, token: r.renter.token, status: 201 }; },
  wrongRole: async () => ({ url: (await deal()).url, body: raise, token: await finance() }),
  outsider: async () => ({ url: (await deal()).url, body: raise, token: await token('renter'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const { r, url } = await deal(); return { url, body: { ...raise, description: '' }, token: r.renter.token }; },
});
contractTests(h, 'GET /v1/cases/{id}', {
  tags: '[FR-14.4]', method: 'GET',
  happy: async () => { const d = await c.disputed(); return { url: party(d), token: d.r.owner.token, status: 200 }; },
  wrongRole: async () => ({ url: party(await c.disputed()), token: await finance() }),
  outsider: async () => ({ url: party(await c.disputed()), token: await token('landlord'), code: 'NOT_A_PARTY' }),
  invalid: async () => ({ url: '/v1/cases/x', token: await token('renter') }),
});
const upload = { content_type: 'application/pdf', size: 1_000 };
for (const [path, body, otherBody, invalid] of [
  ['/evidence/upload-url', upload, { ...upload, size: 2_000 }, { ...upload, size: 0 }], ['/evidence', { note: 'See this.' }, { note: 'And this.' }, { note: '' }], ['/messages', { body: 'Hello' }, { body: 'Hello again' }, { body: ' ' }],
] as const) {
  contractTests(h, `POST /v1/cases/{id}${path}`, {
    tags: '[FR-14.2]', method: 'POST', idempotent: { otherBody },
    happy: async () => { const d = await c.disputed(); return { url: party(d, path), body, token: d.r.owner.token, status: 201 }; },
    wrongRole: async () => ({ url: party(await c.disputed(), path), body, token: await finance() }),
    outsider: async () => ({ url: party(await c.disputed(), path), body, token: await token('agent'), code: 'NOT_A_PARTY' }),
    invalid: async () => { const d = await c.disputed(); return { url: party(d, path), body: invalid, token: d.r.owner.token }; },
  });
}
const decided = () => c.decided(c.ready(c.disputed()), 'refund');
contractTests(h, 'POST /v1/cases/{id}/review-request', {
  tags: '[FR-14.5]', method: 'POST', idempotent: { otherBody: { reason: 'Something else' } },
  happy: async () => { const d = await decided(); return { url: party(d, '/review-request'), body: { reason: WHY }, token: d.r.owner.token, status: 200 }; },
  wrongRole: async () => ({ url: party(await decided(), '/review-request'), body: { reason: WHY }, token: await finance() }),
  outsider: async () => ({ url: party(await decided(), '/review-request'), body: { reason: WHY }, token: await token('landlord'), code: 'NOT_A_PARTY' }),
  invalid: async () => { const d = await decided(); return { url: party(d, '/review-request'), body: {}, token: d.r.owner.token }; },
});

// ── Staff ─────────────────────────────────────────────────────
contractTests(h, 'GET /v1/ops/cases', {
  tags: '[FR-14.3]', method: 'GET',
  happy: async () => ({ url: '/v1/ops/cases', token: (await c.reviewer()).token, status: 200 }),
  wrongRole: async () => ({ url: '/v1/ops/cases', token: await token('renter') }),
  invalid: async () => ({ url: '/v1/ops/cases?queue=nope', token: (await c.reviewer()).token }),
});
contractTests(h, 'GET /v1/ops/cases/{id}', {
  tags: '[FR-14.3]', method: 'GET',
  happy: async () => { const d = await c.disputed(); return { url: ops(d), token: d.ngozi.token, status: 200 }; },
  wrongRole: async () => ({ url: ops(await c.disputed()), token: await finance() }),
  outsider: async () => ({ url: ops({ id: newId() }), token: (await c.reviewer()).token, code: 'NOT_FOUND' }),
  invalid: async () => ({ url: '/v1/ops/cases/x', token: (await c.reviewer()).token }),
});
contractTests(h, 'POST /v1/ops/cases/{id}/assign', {
  tags: '[FR-14.3]', method: 'POST', idempotent: { otherBody: { staff_id: newId() } },
  happy: async () => { const d = await c.disputed(); return { url: ops(d, '/assign'), body: { staff_id: (await c.reviewer()).id }, token: d.lead.token, status: 200 }; },
  wrongRole: async () => { const d = await c.disputed(); return { url: ops(d, '/assign'), body: { staff_id: d.ngozi.id }, token: d.ngozi.token }; },
  outsider: async () => { const lead = await c.leader(); return { url: ops({ id: newId() }, '/assign'), body: { staff_id: lead.id }, token: lead.token, code: 'NOT_FOUND' }; },
  invalid: async () => { const d = await c.disputed(); return { url: ops(d, '/assign'), body: {}, token: d.lead.token }; },
});
type Work = [path: string, tags: string, status: number, ready: () => Promise<Dispute>, body: (d: Dispute) => object, other: object, bad: object];
const works: Work[] = [
  ['/evidence-requests', '[FR-14.3]', 201, () => c.disputed(), (d) => ({ user_id: d.r.owner.id, what: 'The lease', working_days: 2 }), { user_id: newId(), what: 'The lease', working_days: 2 }, { working_days: 9 }],
  ['/messages', '[FR-14.4]', 201, () => c.disputed(), () => ({ body: 'We are looking.' }), { body: 'Still looking.' }, { body: '' }],
  ['/decision', '[FR-14.4]', 200, () => c.ready(c.disputed()), () => ({ outcome: 'refund', reason: WHY }), { outcome: 'release', reason: WHY }, { outcome: 'refund' }],
];
for (const [path, tags, status, ready, body, otherBody, invalid] of works) {
  contractTests(h, `POST /v1/ops/cases/{id}${path}`, {
    tags, method: 'POST', idempotent: { otherBody },
    happy: async () => { const d = await ready(); return { url: ops(d, path), body: body(d), token: d.ngozi.token, status }; },
    wrongRole: async () => { const d = await ready(); return { url: ops(d, path), body: body(d), token: (await c.reviewer()).token }; }, // someone else's case
    outsider: async () => { const d = await ready(); return { url: ops({ id: newId() }, path), body: body(d), token: d.lead.token, code: 'NOT_FOUND' }; },
    invalid: async () => { const d = await ready(); return { url: ops(d, path), body: invalid, token: d.ngozi.token }; },
  });
}
/** A security case, which is closed rather than decided. */
const security = async (): Promise<{ id: Uuid; ngozi: User; lead: User }> => {
  const user = await c.user('renter');
  const id = await h.ctx.db.tx((tx) => h.ctx.ports.cases.open({ kind: 'security', subjectUserId: user.id, raisedBy: { type: 'system', job: 'test' } }, tx));
  return c.staffed(undefined as never, id);
};
contractTests(h, 'POST /v1/ops/cases/{id}/close', {
  method: 'POST', idempotent: { otherBody: { reason: 'Another reason' } },
  happy: async () => { const d = await security(); return { url: ops(d, '/close'), body: { reason: 'Checked' }, token: d.ngozi.token, status: 200 }; },
  wrongRole: async () => ({ url: ops(await security(), '/close'), body: { reason: 'Checked' }, token: (await c.reviewer()).token }),
  outsider: async () => ({ url: ops({ id: newId() }, '/close'), body: { reason: 'Checked' }, token: (await c.leader()).token, code: 'NOT_FOUND' }),
  invalid: async () => { const d = await security(); return { url: ops(d, '/close'), body: {}, token: d.ngozi.token }; },
});
const pending = async () => { const d = await c.ready(c.disputed()); const made = await ok(c.decide(d, 'release')); return { d, url: (what: string) => `/v1/ops/decisions/${made.id}/${what}` }; };
for (const what of ['approve', 'reject']) {
  contractTests(h, `POST /v1/ops/decisions/{id}/${what}`, {
    tags: '[FR-14.6][R27]', method: 'POST', idempotent: { otherBody: { reason: 'Another reason' } },
    happy: async () => { const { d, url } = await pending(); return { url: url(what), body: { reason: 'Read it' }, token: d.lead.token, status: 200 }; },
    wrongRole: async () => { const { d, url } = await pending(); return { url: url(what), body: { reason: 'Read it' }, token: d.ngozi.token }; },
    outsider: async () => ({ url: `/v1/ops/decisions/${newId()}/${what}`, body: { reason: 'Read it' }, token: (await c.leader()).token, code: 'NOT_FOUND' }),
    invalid: async () => { const { d, url } = await pending(); return { url: url(what), body: { reason: '' }, token: d.lead.token }; },
  });
}
const onHold = async () => {
  await c.during('case.decision_hold_days', 7);
  const d = await c.ready(c.disputed());
  const made = await ok(c.decide(d, 'refund'));
  h.clock.advance(7 * DAYS);
  return { d, url: `/v1/ops/decisions/${made.id}/carry-out` };
};
contractTests(h, 'POST /v1/ops/decisions/{id}/carry-out', {
  method: 'POST', idempotent: 'emptyBody',
  happy: async () => { const { d, url } = await onHold(); return { url, body: {}, token: d.ngozi.token, status: 200 }; },
  wrongRole: async () => ({ url: (await onHold()).url, body: {}, token: (await c.reviewer()).token }),
  outsider: async () => ({ url: `/v1/ops/decisions/${newId()}/carry-out`, body: {}, token: (await c.leader()).token, code: 'NOT_FOUND' }),
  invalid: async () => { const { d, url } = await onHold(); return { url, body: { now: true }, token: d.ngozi.token }; },
});

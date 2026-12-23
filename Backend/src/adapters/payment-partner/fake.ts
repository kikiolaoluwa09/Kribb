import { randomUUID } from 'node:crypto';
import type {
  BankReason, Collection, ParsedEvent, PartnerPayout, PartnerRefund, PartnerTransaction, PaymentPartner, Recipient, Transfer,
} from '../../contracts/adapters.js';
import type { Kobo } from '../../contracts/index.js';
import { ZERO, add, applyBps, bps, kobo, minKobo, naira, subtract, sum } from '../../platform/money/index.js';
import { lagosDate, type Clock } from '../../platform/time/index.js';
import { ProviderError } from '../guard.js';
import { signWebhook, verifySignedWebhook } from '../webhook-signature.js';
import type { PartnerEventType } from './events.js';

/** Kribb's own account here, where its fees are sent. */
export const FAKE_REVENUE_ACCOUNT = 'acc_kribb';
type Method = 'createCollection' | 'release' | 'payout' | 'refund' | 'takeBack' | 'getCollection' | 'getBalance';
export interface SignedDelivery { raw: Buffer; headers: Headers; eventId: string; type: PartnerEventType }
export interface DeliveryOptions { reverse?: boolean; duplicate?: boolean; badSignature?: boolean; stale?: boolean }
interface HeldCollection extends Collection { due: Kobo; reference: string }
type PayoutRow = PartnerPayout & { amount: Kobo; accountId: string };

/**
 * A payment partner in memory. It keeps one pooled balance, charges fees out of it (G-15), and can misbehave:
 * `timeoutAfterSuccess` does the work and then times out, and takeDeliveries() returns webhooks late, twice,
 * out of order or badly signed.
 */
export class FakePaymentPartner implements PaymentPartner {
  readonly timeoutAfterSuccess = new Set<Method>();
  readonly unavailable = new Set<Method>();
  private balance = ZERO;
  private readonly accounts = new Map<string, Recipient & { balance: Kobo }>();
  private readonly collections = new Map<string, HeldCollection>();
  private readonly transfers = new Map<string, Transfer[]>();
  private readonly payouts = new Map<string, PayoutRow>();
  private readonly refunds = new Map<string, PartnerRefund & { amount: Kobo }>();
  private readonly seen = new Map<string, { body: string; result: unknown }>();
  private readonly transactions: PartnerTransaction[] = [];
  private queue: { id: string; type: PartnerEventType; data: unknown }[] = [];
  private counter = 0;
  private readonly keys = new Map<string, string>();
  automaticPayouts = false;
  /** Calls that moved money, by key. More than one for a key would be a double payment. */
  readonly moves: { method: Method; key: string }[] = [];

  constructor(private readonly o: {
    clock: Clock; secret?: string;
    fees?: { collectionBps: number; collectionCap: Kobo; payout: Kobo };
    accountNames?: Record<string, string>;
  }) { this.accounts.set(FAKE_REVENUE_ACCOUNT, { accountId: FAKE_REVENUE_ACCOUNT, last4: '0000', accountName: 'KRIBB', balance: ZERO }); }

  private get fees() { return this.o.fees ?? { collectionBps: 100, collectionCap: naira(2_000), payout: naira(50) }; }
  private get secret() { return this.o.secret ?? 'fake-partner-secret'; }
  private ref(kind: string) { return `${kind}_${String(++this.counter).padStart(6, '0')}`; }
  private record(kind: PartnerTransaction['kind'], ref: string, amount: Kobo) { this.transactions.push({ ref, kind, amount, at: this.o.clock.now() }); }
  private fee(ref: string, amount: Kobo) { this.balance = subtract(this.balance, amount); this.record('fee', ref, amount); }
  private emit(type: PartnerEventType, data: unknown) { this.queue.push({ id: `evt_${randomUUID()}`, type, data }); }
  private rejected(why: string) { return new ProviderError('payment', 'rejected', false, { cause: new Error(why) }); }

  private once<T>(method: Method, key: string, body: unknown, work: () => T): T {
    if (this.unavailable.has(method)) throw new ProviderError('payment', 'unavailable', false);
    const text = JSON.stringify([method, body]);
    const before = this.seen.get(key);
    if (before && before.body !== text) throw this.rejected('idempotency key reused with a different body');
    const result = before ? (before.result as T) : work();
    if (!before) this.moves.push({ method, key });
    this.seen.set(key, { body: text, result });
    if (this.timeoutAfterSuccess.delete(method)) throw new ProviderError('payment', 'timeout', true);
    return structuredClone(result);
  }

  async createCollection(i: Parameters<PaymentPartner['createCollection']>[0]): Promise<Collection> {
    const { idempotencyKey, ...body } = i;
    return this.once('createCollection', idempotencyKey, body, () => {
      const ref = this.ref('col');
      const c: HeldCollection = {
        ref, status: 'awaiting_transfer', amountReceived: null, payerName: null, payerNameMatch: null, due: i.amount, reference: i.reference,
        ...(i.method === 'bank_transfer' ? { virtualAccount: { bank: 'Test Bank', number: String(9_000_000_000 + this.counter), name: `Kribb / ${i.payerName}` } } : { checkoutUrl: `https://pay.fake/${ref}` }),
      };
      this.collections.set(ref, c);
      this.keys.set(idempotencyKey, ref);
      return this.publicCollection(c);
    });
  }
  private publicCollection({ due: _due, ...c }: HeldCollection): Collection { return structuredClone(c); }

  async release(i: Parameters<PaymentPartner['release']>[0]): Promise<Transfer[]> {
    const { idempotencyKey, ...body } = i;
    return this.once('release', idempotencyKey, body, () => {
      const total = sum(i.transfers.map((t) => t.amount));
      if (total > this.balance) throw this.rejected('insufficient balance');
      const made = i.transfers.map((t): Transfer => {
        const account = this.accounts.get(t.recipientAccountId);
        if (!account) throw this.rejected('unknown recipient');
        return { ref: this.ref('trf'), recipientAccountId: t.recipientAccountId, amount: t.amount, status: 'created' };
      });
      for (const t of made) {
        const account = this.accounts.get(t.recipientAccountId)!;
        account.balance = add(account.balance, t.amount);
        this.record('transfer', t.ref, t.amount);
      }
      this.balance = subtract(this.balance, total);
      this.transfers.set(idempotencyKey, made);
      return made;
    });
  }
  async payout(i: Parameters<PaymentPartner['payout']>[0]): Promise<PartnerPayout> {
    const { idempotencyKey, ...body } = i;
    return this.once('payout', idempotencyKey, body, () => {
      const account = this.accounts.get(i.recipientAccountId);
      if (!account || account.balance < i.amount) throw this.rejected('insufficient recipient balance');
      account.balance = subtract(account.balance, i.amount);
      const p: PayoutRow = { ref: this.ref('pay'), status: 'processing', amount: i.amount, accountId: i.recipientAccountId };
      this.payouts.set(p.ref, p);
      this.keys.set(idempotencyKey, p.ref);
      this.record('payout', p.ref, i.amount);
      this.fee(p.ref, this.fees.payout);
      return { ref: p.ref, status: p.status };
    });
  }
  async refund(i: Parameters<PaymentPartner['refund']>[0]): Promise<PartnerRefund> {
    const { idempotencyKey, ...body } = i;
    return this.once('refund', idempotencyKey, body, () => {
      if (!this.collections.has(i.paymentRef)) throw this.rejected('unknown payment');
      if (i.amount > this.balance) throw this.rejected('insufficient balance');
      this.balance = subtract(this.balance, i.amount);
      const r = { ref: this.ref('ref'), status: 'pending' as const, amount: i.amount };
      this.refunds.set(r.ref, r);
      this.keys.set(idempotencyKey, r.ref);
      this.record('refund', r.ref, i.amount);
      return { ref: r.ref, status: r.status };
    });
  }
  async createRecipient(i: Parameters<PaymentPartner['createRecipient']>[0]): Promise<Recipient> {
    const r = { accountId: this.ref('acc'), last4: i.accountNumber.slice(-4), accountName: await this.resolveAccountName(i.bankCode, i.accountNumber) };
    this.accounts.set(r.accountId, { ...r, balance: ZERO });
    return r;
  }
  async resolveAccountName(_bankCode: string, accountNumber: string): Promise<string> {
    if (!/^\d{10}$/.test(accountNumber)) throw this.rejected('bad account number');
    return this.o.accountNames?.[accountNumber] ?? 'TEST ACCOUNT';
  }
  verifyWebhook(rawBody: Buffer, headers: Headers): ParsedEvent { return verifySignedWebhook(this.secret, rawBody, headers, this.o.clock.now()); }
  async getCollection(ref: string): Promise<Collection> {
    if (this.unavailable.has('getCollection')) throw new ProviderError('payment', 'unavailable', false);
    const c = this.collections.get(ref);
    if (!c) throw this.rejected('unknown collection');
    return this.publicCollection(c);
  }
  async findTransfer(idempotencyKey: string): Promise<Transfer | null> { return structuredClone(this.transfers.get(idempotencyKey)?.[0] ?? null); }
  private byKey<T>(rows: Map<string, T>, key: string): T | null { return rows.get(this.keys.get(key) ?? '') ?? null; }
  async findCollection(key: string) { const c = this.byKey(this.collections, key); return c && this.publicCollection(c); }
  private outcome = (p: PartnerPayout): PartnerPayout => ({ ref: p.ref, status: p.status, ...(p.failureReason ? { failureReason: p.failureReason } : {}) });
  async findPayout(key: string) { const p = this.byKey(this.payouts, key); return p && this.outcome(p); }
  async findRefund(key: string) { const r = this.byKey(this.refunds, key); return r && { ref: r.ref, status: r.status }; }
  async getPayout(ref: string) { const p = this.payouts.get(ref); if (!p) throw this.rejected('unknown payout'); return this.outcome(p); }
  async getRefund(ref: string) { const r = this.refunds.get(ref); if (!r) throw this.rejected('unknown refund'); return { ref: r.ref, status: r.status }; }
  async automaticPayoutsOff() { return !this.automaticPayouts; }
  async takeBack(i: Parameters<PaymentPartner['takeBack']>[0]): Promise<Transfer> {
    const { idempotencyKey, ...body } = i;
    return this.once('takeBack', idempotencyKey, body, () => {
      const account = this.accounts.get(i.recipientAccountId);
      if (!account || account.balance < i.amount) throw this.rejected('insufficient recipient balance');
      account.balance = subtract(account.balance, i.amount);
      this.balance = add(this.balance, i.amount);
      const t: Transfer = { ref: this.ref('trf'), recipientAccountId: i.recipientAccountId, amount: i.amount, status: 'created' };
      this.transfers.set(idempotencyKey, [t]);
      this.record('transfer', t.ref, i.amount);
      return t;
    });
  }
  async getBalance() {
    if (this.unavailable.has('getBalance')) throw new ProviderError('payment', 'unavailable', false);
    return { available: this.balance as number };
  }
  async listTransactions(day: string): Promise<PartnerTransaction[]> { return this.transactions.filter((t) => lagosDate(t.at) === day); }

  // ── what the outside world does ──
  topUp(amount: Kobo) { this.balance = add(this.balance, amount); }
  private collection(ref: string) { const c = this.collections.get(ref); if (!c) throw new Error('unknown collection'); return c; }
  private emitCollection(type: PartnerEventType, c: HeldCollection) {
    this.emit(type, { ref: c.ref, reference: c.reference, amount_received: c.amountReceived, payer_name: c.payerName, payer_name_match: c.payerNameMatch, ...(c.failureReason ? { failure_reason: c.failureReason } : {}) });
  }
  /** The renter's money is on its way but not confirmed. */
  startPaying(ref: string) { const c = this.collection(ref); c.status = 'processing'; this.emitCollection('collection.processing', c); }
  confirmPayment(ref: string, o: { amount?: Kobo; payerName?: string; nameMatch?: boolean | null } = {}) {
    const c = this.collection(ref);
    const amount = o.amount ?? c.due;
    Object.assign(c, { status: 'confirmed', amountReceived: amount, payerName: o.payerName ?? 'TEST PAYER', payerNameMatch: o.nameMatch === undefined ? true : o.nameMatch });
    this.balance = add(this.balance, amount);
    this.record('collection', ref, amount);
    this.fee(ref, minKobo(applyBps(amount, bps(this.fees.collectionBps)), this.fees.collectionCap));
    this.emitCollection('collection.confirmed', c);
  }
  failPayment(ref: string, reason = 'declined') { const c = this.collection(ref); c.status = 'failed'; c.failureReason = reason; this.emitCollection('collection.failed', c); }
  returnPayment(ref: string, reason = 'returned_by_bank') { const c = this.collection(ref); c.status = 'returned'; c.failureReason = reason; this.emitCollection('collection.returned', c); }
  /** More money into an account that was already paid into. The partner reports it on its own. */
  payAgain(ref: string, amount?: Kobo): string {
    const first = this.collection(ref);
    const c: HeldCollection = { ...first, ref: this.ref('col') };
    this.collections.set(c.ref, c);
    this.confirmPayment(c.ref, amount === undefined ? {} : { amount });
    return c.ref;
  }
  /** A payment nobody here asked for. */
  strayPayment(amount: Kobo): string {
    const ref = this.ref('col');
    this.collections.set(ref, { ref, reference: 'unknown', status: 'awaiting_transfer', amountReceived: null, payerName: null, payerNameMatch: null, due: amount });
    this.confirmPayment(ref);
    return ref;
  }
  disputeCard(ref: string) { this.emit('dispute.created', { ref, amount: this.collection(ref).amountReceived }); }
  creditRecipient(accountId: string, amount: Kobo) { const a = this.accounts.get(accountId)!; a.balance = add(a.balance, amount); }
  /** A line in the partner's list that our books know nothing about. */
  strayTransaction(kind: PartnerTransaction['kind'], amount: Kobo): string { const ref = this.ref('odd'); this.record(kind, ref, amount); return ref; }
  /** Changes what the partner says it received, to test reconciliation. */
  misreport(ref: string, amount: Kobo) { const t = this.transactions.find((x) => x.ref === ref && x.kind !== 'fee')!; t.amount = amount; }
  setBalance(amount: Kobo) { this.balance = amount; }
  collectionRefs(): string[] { return [...this.collections.keys()]; }
  payoutRefs(status: PartnerPayout['status'] = 'processing'): string[] { return [...this.payouts.values()].filter((p) => p.status === status).map((p) => p.ref); }
  refundRefs(status: PartnerRefund['status'] = 'pending'): string[] { return [...this.refunds.values()].filter((r) => r.status === status).map((r) => r.ref); }
  finishPayout(ref: string, status: 'paid' | 'failed' | 'returned', reason: BankReason = 'account_closed') {
    const p = this.payouts.get(ref);
    if (!p) throw new Error('unknown payout');
    p.status = status;
    if (status !== 'paid') p.failureReason = reason;
    if (status !== 'paid') { const a = this.accounts.get(p.accountId)!; a.balance = add(a.balance, p.amount); }
    this.emit(`payout.${status}`, { ref, amount: p.amount, ...(status === 'paid' ? {} : { failure_reason: reason }) });
  }
  finishRefund(ref: string, status: 'succeeded' | 'failed') {
    const r = this.refunds.get(ref);
    if (!r) throw new Error('unknown refund');
    r.status = status;
    if (status === 'failed') this.balance = add(this.balance, r.amount);
    this.emit(`refund.${status}`, { ref, amount: r.amount });
  }
  /** Signed webhooks waiting to go out. Nothing is sent until a test (or the dev server) takes them, which is how "late" works. */
  takeDeliveries(o: DeliveryOptions = {}): SignedDelivery[] {
    const events = o.reverse ? this.queue.reverse() : this.queue;
    this.queue = [];
    const out = events.map((e): SignedDelivery => {
      const raw = Buffer.from(JSON.stringify(e));
      const at = new Date(this.o.clock.now().getTime() - (o.stale ? 6 * 60_000 : 0));
      return { raw, headers: signWebhook(o.badSignature ? 'wrong-secret' : this.secret, raw, at), eventId: e.id, type: e.type };
    });
    return o.duplicate ? out.flatMap((d) => [d, d]) : out;
  }
  recipientBalance(accountId: string): Kobo { return this.accounts.get(accountId)?.balance ?? kobo(0); }
}

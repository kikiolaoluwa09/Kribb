import { describe, expect, it } from 'vitest';
import { createBachs } from '../../src/adapters/payment-partner/bachs.js';
import { kobo } from '../../src/platform/money/index.js';
import { lagosDate, systemClock } from '../../src/platform/time/index.js';

/**
 * The real sandbox. Runs only where the three variables below are set, for example in a nightly job; it is skipped everywhere else.
 * It is also what settles the field names marked (unverified) in bachs.ts (G-106).
 */
const { SANDBOX_PAYMENT_API_KEY: apiKey, SANDBOX_BANK_CODE: bankCode, SANDBOX_ACCOUNT_NUMBER: accountNumber } = process.env;

describe.skipIf(!apiKey || !bankCode || !accountNumber)('the partner’s sandbox', { timeout: 60_000 }, () => {
  const bank = createBachs({ mode: 'sandbox', apiKey: apiKey ?? 'sk_sandbox_', webhookSecret: 'unused', clock: systemClock });
  const amount = kobo(100_000);
  it('collects: the same key gives the same account, and it can be found by key', async () => {
    const i = { amount, method: 'bank_transfer' as const, reference: crypto.randomUUID(), payerName: 'Test Renter', expiresAt: new Date(systemClock.now().getTime() + 3_600_000), idempotencyKey: crypto.randomUUID() };
    const first = await bank.createCollection(i);
    expect((await bank.createCollection(i)).ref).toBe(first.ref);
    expect((await bank.findCollection(i.idempotencyKey))?.ref).toBe(first.ref);
    expect((await bank.getCollection(first.ref)).status).toBe('awaiting_transfer');
  });
  it('transfers, pays out and refunds, each once', async () => {
    expect(await bank.automaticPayoutsOff()).toBe(true);
    const to = await bank.createRecipient({ userId: crypto.randomUUID(), bankCode: bankCode!, accountNumber: accountNumber! });
    const [release, payout] = [crypto.randomUUID(), crypto.randomUUID()];
    const send = () => bank.release({ dealRef: 'KRB-SANDBOX', transfers: [{ recipientAccountId: to.accountId, amount }], idempotencyKey: release });
    expect((await send())[0]!.ref).toBe((await send())[0]!.ref);
    const paid = await bank.payout({ recipientAccountId: to.accountId, amount, idempotencyKey: payout });
    expect((await bank.findPayout(payout))?.ref).toBe(paid.ref);
    const collected = (await bank.listTransactions(lagosDate(systemClock.now()))).find((t) => t.kind === 'collection');
    if (!collected) return; // nobody has paid into the sandbox today, so there is nothing to refund
    const key = crypto.randomUUID();
    const back = await bank.refund({ paymentRef: collected.ref, amount: kobo(100), idempotencyKey: key });
    expect((await bank.findRefund(key))?.ref).toBe(back.ref);
  });
});

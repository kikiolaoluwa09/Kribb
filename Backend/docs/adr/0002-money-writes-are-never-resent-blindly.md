# 2. A provider write with an unknown outcome is never resent

**Status:** accepted

**Context.** A timeout says nothing about whether the payment partner acted. Resending could pay twice.

**Decision.** `adapters/guard.ts` wraps every provider: a 10-second limit, a circuit breaker and retries. Reads are retried. Writes are retried only when the provider certainly didn't receive them. Otherwise the caller gets a `ProviderError` marked as an unknown outcome.

**Consequences.** Callers look first (`findTransfer`, `getCollection`), then resend with the same idempotency key.

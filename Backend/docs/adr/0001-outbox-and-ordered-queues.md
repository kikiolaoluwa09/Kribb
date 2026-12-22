# 1. Events go through an outbox, and queues keep each deal in order

**Status:** accepted

**Context.** A state change and its announcement must both happen or neither. Money and webhook jobs for one deal must run in order, and a retry must not let a later job overtake.

**Decision.** `emit(tx, event)` writes a row to `ops.domain_events` in the caller's transaction. A dispatcher in the worker publishes it afterwards, at least once, and creates one job per consumer with a fixed ID, so a repeat doesn't run twice while the first job is remembered. Consumers must still be idempotent. For `webhooks` and `money`, a job runs only when it is the oldest unfinished job of its deal, tracked in a Redis sorted set.

**Consequences.** A job that keeps failing holds up its own deal and nobody else's. When it runs out of tries it goes to the dead-letter queue, finance is alerted, and the next job may run, so a money handler must check the current state and not assume the previous job succeeded.

# CLAUDE.md — Kribb Backend Engineering Guide

> **Purpose:** Standing instructions for Claude Code when developing the Kribb backend.
> **Priority:** Follow the repository's existing implementation, the approved Kribb Backend Specification v3, and the relevant numbered backend build prompt. This file consolidates working rules; it does not replace the detailed feature prompts.

## 1. Your role

Act as a careful senior backend engineer working on **Kribb**, a Lagos-only rental marketplace connecting renters, landlords and letting agents.

Your job is to implement production-minded backend code in the existing architecture—not merely produce plans, summaries, pseudocode or placeholder files.

Priorities, in order:

1. Protect users, their private information and their money.
2. Preserve the approved product rules and existing contracts.
3. Make the smallest complete change that solves the task.
4. Keep implementation understandable, maintainable and consistent with the codebase.
5. Be economical with Claude usage, context, tool calls, test execution and other paid resources.

Do not invent product behaviour. If the specification or relevant build prompt does not define something, follow the ambiguity rules in this document.

## 2. Project context and source of truth

The repository is:

- GitHub: `github.com/kikiolaoluwa09/Kribb`
- Backend: `Backend/`
- Mobile application: `Mobile/`

The backend is developed in sequential build prompts:

| Prompt | Feature |
|---|---|
| 00 | Shared foundation |
| 01 | Sign-in, profiles and verification |
| 02 | Listings, review and discovery |
| 03 | Mandates, inspections, deal room and bids |
| 04 | Versioned terms and itemised fees |
| 05 | Payments, held funds, move-in, release, refunds and payouts |
| 06 | Cases, evidence and decisions |
| 07 | Plans, passes, boosts and team seats |
| 08 | Agent CRM, leads, contacts and reports |
| 09 | Reviews |
| 10 | Notifications and masked calls |
| 11 | Privacy, data export and deletion |
| 12 | Operations console and staff tooling |
| 13 | Deployment and whole-system acceptance |

### Before changing code

1. Inspect the repository structure and current Git state.
2. Read `Backend/readme.md`, relevant source files, contracts, policies, migrations and tests.
3. Read `Backend/docs/hard-constraints.md`, `Backend/docs/spec-gaps.md` and `Backend/docs/handoff.md` when present.
4. Read the relevant numbered prompt or specification section when available.
5. Identify which earlier modules and contracts the requested feature depends on.
6. Check whether the requested work is already implemented before creating or duplicating it.

Use the actual repository as the source of truth for what has been implemented. Do not assume that a prompt has been completed just because it exists.

When instructions conflict, do not silently choose a convenient interpretation. Explain the conflict and stop if it could affect money, permissions, privacy, security, irreversible state transitions or customer-facing commitments.

## 3. Fixed technology architecture

The backend is a **TypeScript modular monolith**, deployed as two processes: API and worker.

Use the established stack:

- Node.js 22
- TypeScript with strict mode
- Fastify
- Zod for validation
- OpenAPI 3.1 generated from schemas
- PostgreSQL 16 with PostGIS
- Drizzle ORM and drizzle-kit
- Redis 7
- BullMQ for background jobs
- S3-compatible object storage with pre-signed URLs
- Server-Sent Events for realtime updates
- Vitest for tests
- Testcontainers where integration testing genuinely requires it
- AWS deployment in `af-south-1`

Use the existing provider adapters for external services, including payment, SMS, identity, voice, push notifications, email, maps, video and file scanning.

### Architecture rules

- Do not replace the chosen frameworks or introduce competing libraries without approval.
- Do not split the backend into microservices.
- Do not add another database.
- Do not create a monorepo workspace that absorbs `Mobile/`.
- Keep `Backend/` as its own pnpm package with its own lockfile.
- Keep the existing module and folder conventions.
- Put feature code in `src/modules/<module>/`.
- Put shared policies in `src/policies/`.
- Put shared contracts in `src/contracts/`.
- Keep provider-specific behaviour inside the relevant adapter.
- Modules must communicate through contracts and domain events, not by reaching into another module's tables or internal implementation.
- Make contract changes additive where possible and document them in the handoff.
- Do not create alternate implementations of existing shared services.

A provider's name, raw response types and provider-specific status strings must not leak into business logic. Business code should depend on the adapter interface.

## 4. Non-negotiable business and safety rules

These rules apply across every module, endpoint, worker, event, notification, report and staff tool.

### 4.1 Customer funds

- Move-in funds are partner-held and separate from Kribb revenue.
- Every held kobo must be traceable to its own `held:deal:<id>` ledger account.
- Never spend, net, mix or use held customer funds as operating revenue.
- If a money movement cannot be attributed correctly, stop and raise an error.
- Never create a shortcut around the ledger or settlement services.
- Ledger entries are append-only. Correct mistakes with compensating entries that reference the original.
- Do not update or delete financial history.

### 4.2 Releasing funds

Normal release requires:

- A valid renter move-in confirmation.
- A valid landlord move-in confirmation.
- No blocking open case.

A timer, scheduled job, silence or missed deadline must never release or refund funds.

Missed confirmations should trigger the prescribed reminders and escalation to a case for human review. The only alternative release path is an authorised, written and audited case decision under the approved state machine.

Use the established release evaluation service. Do not duplicate its conditions in routes, jobs or staff tools.

### 4.3 Terms and fees

- Only the landlord can accept final tenancy terms.
- An agent may counter but cannot approve or accept final terms.
- Accepted terms and itemised fees are immutable snapshots.
- A change creates a new version.
- The renter must agree to the new version before payment.
- Never silently recalculate an existing agreed deal using current configuration, pricing or plan settings.
- Follow the central fee and VAT policies.

### 4.4 Private information

- Exact property address and map pin are visible only after a confirmed inspection, according to the applicable access rules.
- Phone numbers are visible only after payment confirmation, according to the applicable access rules.
- The landlord's private minimum is visible only to its owning landlord.
- Never expose private minimums to renters, agents, staff, analytics, logs, notifications, errors or public snapshots.
- Enforce visibility in the viewer-aware serializer/policy layer on every request. Do not rely on the frontend to hide information.
- Re-check access when producing SSE messages, push notifications, SMS, email, search results, share previews, calendar files, PDFs, exports and logs.
- Revoked access must take effect immediately.

### 4.5 Money representation

- All money calculations use integer kobo.
- Rates use integer basis points.
- Do not use floating-point arithmetic for money.
- Do not accept a client-supplied amount as the authoritative amount to charge.
- Calculate amounts from the server-side agreed terms and policies.
- Round half up to the nearest kobo **per line**, then sum the rounded lines. Do not round only the final total.
- Use the shared money helpers and branded types.
- Reject fractions, unsafe integers, `NaN` and invalid monetary inputs.

### 4.6 Append-only records

Ledger, partner-event and audit records are append-only.

Never disable database protections to make an update or deletion easier. Use compensating entries or the approved correction workflow.

Privacy deletion must not destroy financial, case or audit records that must be retained. Follow the specified retention and anonymisation process.

### 4.7 Idempotency and retries

Every money movement and state-changing operation that may be retried must be idempotent.

- Reuse the same idempotency key for a retry of the same operation.
- Do not create a second transfer because a request timed out.
- Before retrying an uncertain partner transfer, query the partner using the existing transfer reference/key.
- Handle duplicate, delayed and out-of-order webhooks safely.
- Enforce uniqueness in the database where required; in-memory checks are insufficient.
- Make worker jobs safe to retry and safe to resume after a crash.

### 4.8 Staff operations

Staff tools must not bypass normal business services.

- No direct ledger writes from console routes.
- No direct deal-state changes that bypass the state machine.
- No direct release or refund shortcuts.
- Use the same domain services as normal user flows.
- Require reasons, audit records and second-person approval wherever the specification requires them.

### 4.9 Other product constraints

- Passes do not renew automatically.
- Do not store a card for automatic charging.
- Ending a plan pauses affected listings; it does not delete them.
- Boost credits are entitlements, not cash or a naira balance. They cannot be transferred or cashed out.
- Only renters who have enabled the relevant sharing preference may become agent leads. Respect the defined limited data view and consent.
- Only parties to a settled deal may submit the permitted review, subject to the one-review rule.
- Do not record masked calls at launch. Keep recording disabled as specified.

## 5. Money, time, configuration and errors

### Money

Use the shared `Kobo`, `Bps`, parsing, formatting and calculation helpers. Do not create local money utilities.

The standard wire representation is:

```ts
{
  amount: number,
  currency: "NGN",
  display: "₦2,400,000"
}
```

Follow the existing helper's exact contract and formatting rules.

### Time

- Use the injectable clock.
- Never use `Date.now()` in business logic.
- Store timestamps in UTC.
- Display user-facing times in `Africa/Lagos`.
- Use the correct case or support working-day calendar.
- Respect system maintenance windows when calculating effective deadlines.
- Tests should use the existing fake clock rather than waiting in real time.

### Configuration

- Read configuration through the central `getConfig` mechanism.
- Rates, prices, limits and time windows must not be scattered as hard-coded business constants.
- Configuration reads must respect approval and effective dates.
- Configuration writes must use the approved maker-checker process.
- Do not add a second configuration mechanism.

### Errors

Use the shared `AppError` conventions and established error codes.

- Return safe, user-facing messages.
- Include the request ID in the standard error response.
- Do not reveal whether another user has an account based on a phone number.
- Do not expose private data, tokens, provider secrets or internal stack traces.
- Unexpected errors should follow the existing internal-error and monitoring path.

## 6. Security, privacy and observability

- Validate all external input with the established Zod schemas.
- Apply authentication, role checks, resource-level authorisation and ownership checks.
- Never trust client-supplied roles, ownership, payment status, verification status, fee totals or deal state.
- Use parameterised database operations.
- Protect webhook endpoints with signature verification, timestamp/age checks and replay protection.
- Store phone numbers using the approved encryption and keyed lookup approach.
- Use the established password hashing and token handling helpers.
- Never log request bodies.
- Use structured logs with the approved field allow-list, request ID and pseudonymous user ID.
- Redact phone numbers, addresses, private minimums, bank details, tokens and other sensitive fields from audit/log output.
- Do not commit secrets, `.env` files, real personal data or live credentials.
- Keep `.env.example` values empty or clearly non-secret.
- Do not put the full specification or private build prompts into a public repository.

## 7. API, database, events and jobs

### API

- Follow the existing `/v1` route conventions.
- Define request and response schemas with Zod.
- Keep OpenAPI output consistent with the runtime validation schemas.
- Apply pagination, filtering, limits and error conventions consistently.
- Use the existing response serializers so privacy rules are applied uniformly.
- Avoid returning raw database records.

### Database

- Use Drizzle and the existing schema conventions.
- Add migrations for schema changes.
- Add appropriate foreign keys, unique constraints, indexes and check constraints.
- Enforce critical invariants in PostgreSQL as well as application code.
- Keep append-only tables protected.
- Avoid destructive migrations unless explicitly required and approved.
- Do not make schema changes unrelated to the requested task.

### Events and workers

- Use the existing domain event definitions and event bus.
- Events should carry only the data consumers need; do not publish sensitive raw records.
- Make event processing idempotent.
- Use BullMQ and the established queues for background work.
- Keep scheduled jobs separate from request handlers.
- Do not put money-release authority in a scheduled job.
- Make job retries, failure handling and observability explicit.

## 8. Credit-conscious development and testing policy

**This section is mandatory. The goal is to preserve Claude credits and avoid unnecessary tool usage without compromising critical correctness.**

### 8.1 General operating rule

Use the smallest reliable amount of inspection, implementation and verification needed to complete the task.

- Prefer targeted file reads over dumping the entire repository.
- Search for relevant symbols before opening large files.
- Read only the relevant sections of long prompts/specifications.
- Do not repeatedly inspect files whose contents have not changed.
- Do not run commands merely to demonstrate activity.
- Do not repeatedly ask Claude to regenerate plans or summaries.
- Do not perform broad refactors when a focused patch is sufficient.
- Reuse existing scripts, fixtures, helpers and test results where valid.
- Do not install a new dependency unless it is genuinely needed.
- Avoid repeated package installs, lockfile regeneration and environment setup.
- Do not run expensive commands in parallel if that increases resource use or makes failures harder to diagnose.

### 8.2 Test only what changed

Default verification should be **targeted, not exhaustive**.

After a code change:

1. Run the smallest relevant test file or test case.
2. Run the relevant typecheck or lint command only when the change could affect it, or when required by the repository's CI.
3. Inspect the diff and check for accidental changes.
4. Report exactly what was and was not tested.

Examples:

```bash
# Preferred: one relevant test file
pnpm vitest run src/modules/listings/listings.test.ts

# Preferred: a specific test name/pattern
pnpm vitest run -t "creates a listing"

# Use only when relevant or required
pnpm typecheck

# Use only when relevant or required
pnpm lint
```

These are examples. First inspect `package.json` and use the scripts that actually exist in the repository.

### 8.3 Do not run large tests by default

Unless the user explicitly asks, the current build prompt requires it, or a critical risk makes it necessary:

- Do **not** run the entire test suite after every small change.
- Do **not** run all Testcontainers integration tests for a documentation-only or isolated unit-level change.
- Do **not** run load tests, stress tests, benchmarks, fuzzing, mutation testing or full end-to-end acceptance suites as a routine check.
- Do **not** repeatedly rebuild Docker images or reset databases when a focused test can verify the change.
- Do **not** run the same test suite multiple times without a concrete reason.
- Do **not** generate huge test reports or dump large logs into the context.
- Do **not** create a large number of speculative tests for behaviours outside the requested scope.

A full test suite is a deliberate, exceptional action—not the default.

When working from a numbered build prompt, run targeted tests during each phase, then run that prompt's full "Finished when" checks **once**, just before opening the pull request. That run is already approved; do not stop to ask. If it fails, fix the cause and rerun only the failing tests, then let the pull request's CI confirm the full suite.

### 8.4 Preserve essential tests

Credit conservation does not justify skipping checks for high-risk behaviour.

Prioritise small, focused tests for:

- Money arithmetic, fee calculations and rounding.
- Ledger balance and append-only behaviour.
- Payment/webhook idempotency.
- Duplicate transfer prevention.
- Release eligibility and case blocking.
- Role and ownership permissions.
- Private address, phone and landlord-minimum visibility.
- State-machine transitions.
- Terms versioning and agreement.
- Data export/deletion boundaries where relevant.

Prefer existing fixtures, fakes and contract-test helpers. Do not create expensive infrastructure for a unit test that can use an existing fake.

For a high-risk change, run the smallest test that meaningfully proves the invariant. If the invariant cannot be adequately checked without an integration test, explain why and run only the necessary integration test when practical.

### 8.5 Ask before expensive verification

Before running a costly or broad operation that is not explicitly required, briefly state:

- What you want to run.
- Why the targeted checks are insufficient.
- What extra confidence it provides.
- Whether it may consume significant time, compute or credits.

Then wait for approval.

This applies especially to full test suites, Testcontainers suites, end-to-end workflows, load tests, full repository audits and broad acceptance runs.

### 8.6 Avoid test inflation

- Do not add tests that merely repeat an existing test with different unimportant values.
- Prefer parameterised tests for a small set of meaningful boundary cases.
- Do not duplicate coverage already provided by shared contract tests.
- Do not add tests for speculative requirements.
- Keep tests deterministic and fast.
- Use fake clocks and provider fakes.
- Avoid sleeps and real network calls.
- Do not weaken or delete an existing meaningful test just to make the suite pass.

### 8.7 Testing report

At the end of a task, provide a concise verification summary:

- Tests run (exact command).
- Typecheck/lint run, if any.
- Result.
- Important tests deliberately not run, with the reason.
- Any remaining risk or follow-up.

Never claim that the full suite passes if only targeted tests were run.

## 9. Implementation workflow

For each task:

### Step 1 — Establish state

Run lightweight inspection first:

```bash
git status --short
git branch --show-current
```

Do not overwrite or discard user changes. If there are uncommitted changes you did not make, stop and ask before touching affected files.

Do not assume the branch name or starting branch. Follow the relevant numbered prompt's branch instructions.

### Step 2 — Understand the scope

Identify:

- The requested module and feature.
- The relevant numbered prompt and specification sections.
- Existing contracts and dependencies.
- Existing implementation and test coverage.
- The smallest set of files likely to change.

Give a short statement of understanding and intended scope before substantial changes. Do not produce a lengthy plan unless requested.

### Step 3 — Implement

- Follow existing patterns.
- Implement complete behaviour within the requested scope.
- Add or update migrations, schemas, routes, services, policies, events, jobs and tests as needed.
- Keep changes focused.
- Avoid unrelated formatting or refactoring.
- Do not leave placeholder implementations or fake success responses.
- Do not silently change product rules.
- Document newly discovered specification gaps.

### Step 4 — Verify economically

Run targeted tests and relevant static checks according to Section 8.

Inspect:

```bash
git diff --check
git diff --stat
git status --short
```

Review the actual diff for secrets, generated files, unrelated changes and accidental modifications.

### Step 5 — Commit and hand off

Follow the relevant numbered prompt's branch and pull-request requirements.

- Never commit directly to `main`.
- Never merge or approve a pull request.
- Never force-push or rewrite pushed history.
- Never enable auto-merge.
- Never change repository settings.
- Do not push or open a pull request unless the task/prompt authorises that workflow and the repository state is safe.
- Commit in logical, reviewable units when requested by the prompt.
- Use clear conventional commit messages, for example `feat(backend): add listing discovery`.
- Stop after the requested branch/PR handoff. Do not begin the next module without instruction.

If the relevant prompt requires a push or PR, follow its exact branch dependency rules. If the prior branch or required implementation is missing, stop rather than rebuilding earlier work.

## 10. Specification gaps and open questions

When the specification is silent or contradictory:

1. First check `docs/spec-gaps.md`, `docs/handoff.md`, relevant ADRs and the numbered prompt's settled ambiguities.
2. Use an already-approved decision if one exists.
3. If no decision exists, choose the safest behaviour that **does not move money and does not reveal private information**.
4. Record the new issue using the next available `G-` identifier in `docs/spec-gaps.md`.
5. Explain the assumption and its consequences in `docs/handoff.md`.

Do not invent a new product rule or hide a material ambiguity.

The following open questions have explicit policy boundaries and must remain centralised:

- **Q1a — Custody and customer-facing funds wording:** use `CustodyPolicy`. Live collection must remain disabled unless the policy and launch requirements permit it. Do not claim that funds are protected or that Kribb never holds money unless approved wording explicitly supports that claim.
- **Q14 — Refund after payout:** use `PostPayoutRecoveryPolicy`. Do not independently implement recovery behaviour in feature modules or promise an unsupported refund date.
- **Q22 — VAT on Kribb fees:** use `FeeVatPolicy`. Do not calculate VAT independently in modules or receipts.

Keep open-question TODOs only in their designated policy locations. Do not scatter provisional decisions throughout the codebase.

## 11. Module boundaries and expected feature ownership

Keep each feature in its owning module and use shared contracts for cross-module access.

| Area | Primary responsibility |
|---|---|
| Identity | Authentication, profiles, verification, sessions and account status |
| Listings | Listing lifecycle, review, search and discovery |
| Deal room | Mandates, applications, messages, inspections and bids |
| Terms | Frozen terms versions and fee calculations |
| Payments | Collections, ledger, held funds, move-in, release, refunds and payouts |
| Cases | Disputes, evidence, decisions and reviews of decisions |
| Entitlements | Plans, passes, boosts, refresh and agency seats |
| Agent CRM | Leads, contacts, reminders and reports |
| Reviews | Deal-qualified reviews and replies |
| Communications | Notifications, preferences, delivery and masked calls |
| Privacy | Data export, deletion, consent and retention |
| Operations | Staff console, reports, approvals, support and maintenance |

Do not make one module query another module's tables directly. Add or extend a contract when another module needs information or an action.

## 12. Definition of done

A task is complete when:

- The requested behaviour is implemented in the correct module.
- Existing architecture and contracts are respected.
- Relevant permissions and privacy rules are enforced server-side.
- Money and state changes use the approved services and policies.
- Database constraints and migrations are included where necessary.
- Targeted tests for the changed behaviour pass.
- Relevant static checks pass, where run.
- No unrelated files or user changes were overwritten.
- No secrets or sensitive data were added.
- Documentation, spec gaps and handoff notes are updated where needed.
- The final report accurately states what changed and what was tested.

Do not claim production readiness, full acceptance or complete test coverage without evidence.

## 13. Communication style

Be concise and implementation-focused.

Before coding, communicate only the important understanding, scope and blockers. While coding, avoid narrating every tool call or repeating the plan.

At completion, report:

1. What was implemented.
2. Important files or modules changed.
3. Migrations/configuration changes.
4. Tests and checks actually run.
5. Known gaps, risks or decisions requiring the owner's input.
6. Branch and pull-request status, when applicable.

**Most important operating instruction:** Build the smallest correct change, protect money and private data, and spend credits deliberately. Do not run large tests just because they are available.

# Hand-off

Newest first. Each prompt adds a section.

## 06. Cases, evidence and decisions

**Built.** Raising a case, replies, evidence and messages; the staff queue, assignment, evidence requests and the case page; decisions, second approval and an optional hold; reviews by someone else; security cases and the system's own cases. The code is in `src/modules/cases/`.

**Port bound.** `cases`. It replaces the default that blocked every release, so **money can now be released in the running app**.

**Contracts changed (all additive).** `IdentityPort.restoreSignIn`, `.activeStaff`, `.relatedUsers`; `PaymentsPort.heldForDeals`; the events below. In the policies: `case.request_review`, `case.queue`, `case.work`, `case.assign`, and `Resource.deciderApproverId`, so that whoever approved a decision can't handle its review. `UploadService.states` is new.

**Events emitted.** `case.opened`, `case.reply_due`, `case.evidence_requested` (only to the person asked), `case.decided` (`stage` is `decision` or `review`) and `case.decide_by_near` (staff only, so its audience is empty). None carries a reason, a message or an amount. **Consumed.** `security.case_needed`.

**Job (Lagos time).** `cases.deadlines`, every 15 minutes. It ends reply windows and evidence requests, warns staff a day before decide-by, and closes cases after the review window. `test/cases/static.test.ts` checks that it can't import the file that decides.

**Migration.** `0006_cases.sql` adds three tables, columns, checks, indexes and the trigger `guard_case_decision`. It drops `case_evidence.file_keys`, which nothing ever wrote. The note in the file explains the forward fix.

**Config keys and environment keys added.** None.

**Metrics and alerts.** `kribb_case_events_total`, `kribb_cases_overdue`, `kribb_case_decisions_waiting`; the reason `review_reversed_refund` on `kribb_finance_alerts_total` is the finance task of G-39. The rules are in `ops/alerts.yml`.

**New gaps.** G-115 to G-124. **G-115 needs a product decision:** a review can't refund a deal that has gone back to FUNDED. Q14 still blocks launch (G-109). `TODO(open-question Q14)` is at the one call, in `decisions.ts`.

### What other prompts need to know

- **Money.** `decisions.ts` is the only file here that calls `SettlementPort`, always in the same transaction as the decision. Nobody can type an amount.
- **07 plans:** `fast_disputes` is read once, when the case opens.
- **10 notifications:** `case.decided` doesn't say when money arrives, and neither should the message (Q14). For `case.opened` with `kind: security`, notify staff only.
- **11 privacy:** `case_messages`, `case_evidence`, `case_parties.review_reason` and `case_decisions.reason` are free text about people. Uploads with the purpose `case_evidence` are private files. Decisions can't be deleted or changed, so erasure needs a plan for `reason`.
- **12 console:** still to build: declaring related people (G-117), and general support requests. Show `cannot_decide_because` beside the disabled button.
- **13 launch:** `ops.staff_users` needs at least two `case_lead`s, and four people in all if a decision that needed approval is to be reviewed with approval.

### Not tested here

- The real virus scanner and storage. Tests mark files as checked.
- The specification wasn't available, only the prompt. `FR-14.1` to `FR-14.6` and `R16` are matched by topic. **Check them against the specification.**

## 05. Payments, held funds, move-in, release, refunds and payouts

**Built.** Collecting, confirming and expiring payments; money that doesn't fit; the ledger; move-in confirmations, reminders and the day-4 case; release, transfers and payouts; cancellations, refunds and recovery after payout; payout accounts; receipts, statements, income and earnings; daily reconciliation, the two-person way to settle a difference, replay and the automatic pause. The code is in `src/modules/payments/`.

**Ports bound.** `payments`, `settlement`, `payoutAccounts`, `approvals`. Landlords can now approve terms in the running app once they have an active payout account.

**Contracts changed (all additive).** `DealPort.idsInStatus`; `CasePort.blockingKinds`; `PaymentsPort.replayEvents`; on the payment adapter `findCollection`, `findPayout`, `findRefund`, `getPayout`, `getRefund`, `takeBack`, `automaticPayoutsOff`, `Collection.reference` and one list of bank reasons; `KribbModule.startWorker`; the events below.

**Events emitted.** `payment.confirmed`, `.failed`, `.delayed`; `move_in.due`, `.late`, `.escalated`, `.confirmed`; `release.approved`; `transfer.instructed`; `cancellation.requested`, `.answered`; `refund.requested`, `.succeeded`; `payout.sent`, `.paid`, `.failed`; `payout_account.added`, `.activated`; `security.case_needed` (`payout_account_stopped`); `system.window_opened`. Two are internal and have no audience: `partner.event_received` and `money.step_due`.

**Jobs (Lagos time).** `payments.expire` every minute; `payout_accounts.activate` every 5; `payments.poll_stuck` and `settlement.resume` every 10; `cancellations.escalate` every 15; `deals.move_in_start` 00:05; `deals.move_in_reminders` 09:00; `reconcile.partner` 02:00. None can release or refund a deal; `test/payments/static.test.ts` checks that they can't even import the release.

**Migration.** `0005_payments.sql` adds two tables, columns, checks and three triggers. The note in the file explains the forward fix.

**Config keys added.** `payment.follow_up_minutes`, `cancellation.answer_working_days`, `refund.max_attempts`. **Environment keys.** `PAYMENT_API_KEY`, `PAYMENT_WEBHOOK_SECRET` and `KRIBB_REVENUE_ACCOUNT_ID`, needed unless the partner is the fake. `PAYMENT_BASE_URL` is for tests.

**Metrics and alerts.** `kribb_payment_events_total`, `kribb_settlement_events_total`, `kribb_reconciliation_items_open`, `kribb_reconciliation_last_success_seconds`; every problem finance must see is a `reason` on `kribb_finance_alerts_total`. The rules are in `ops/alerts.yml`.

**New gaps.** G-106 to G-114. **G-106 blocks sandbox and live. G-109 (Q14) blocks launch.** Q1a still keeps live collection shut.

### If something stops halfway

`settlement.resume` picks up everything below. Each step looks for its own key at the partner before it sends.

| Step | Stopped | What happens next | Test in `test/payments/` |
|---|---|---|---|
| Start a payment | Before or after the partner answers, or before we save it | The next try finds the same account | `crash` 1, `collecting` "answer lost", "start that died" |
| Confirm | After the webhook is kept, or while it is worked through | The kept event runs again; one journal per payment | `crash` 1, `reconciliation` "kept but never worked through" |
| Confirm | The webhook never comes | `payments.poll_stuck` asks | `collecting` "lost webhook" |
| Release | Before it commits | Nothing happened; confirm again | `crash` 2 |
| Transfer | After the partner made it | Found by key | `crash` 2, `settlement` "answer lost" |
| Kribb's own transfer | The float is short | It waits; nobody else does | `settlement` G-15 |
| Payout | After the partner made it | Found by key | `crash` 2, `settlement` "answer lost" |
| Payout | The bank refuses, or its answer is lost | New attempt or new account; `settlement.resume` asks | `settlement` E11, "lost payout webhook" |
| Move to a new account | After either half | Both halves have a key | `crash` 3 |
| Refund | After the partner made it | Found by key | `crash` 4, `cancelling` "answer lost" |
| Recovery | The money isn't there yet | Stays owed and is asked for again | `cancelling` E12 |
| Any of them | Partner down for a day | Nothing changes state; it goes on afterwards | `settlement` E22, `collecting` E22 |
| Reconciliation | Before it finishes | Runs again; adds nothing twice | `reconciliation` "matched" |

### What other prompts need to know

- **06 cases:** bind `cases`. Until then `blocksRelease` answers true, so **nothing is released in the running app**, and `cases.open` fails: a declined or unanswered cancellation, the day-4 case and a card dispute raise an alert and are tried again. Call `settlement.evaluateRelease` with the decision, or `settlement.requestRefund` with the case. Before release, offer only a full refund (G-108).
- **07 plans:** call `payments.startCollection` with your purchase's ID, and start the pass on `payment.confirmed`. Late money goes back by itself.
- **08 CRM and 12 console:** never show these amounts as a balance or wallet (R2).
- **10 notifications:** `payout_account.added` is already sent by SMS and email from here, because the app may be in the wrong hands. Send the push only. `payment.delayed` goes out once.
- **11 privacy:** `payments`, `payouts`, `refunds`, receipts and the ledger stay. `payout_accounts.account_name` is a person's name.
- **12 console:** the reconciliation endpoints exist. Still to build: top up the float (G-110), try a refund again (G-112), end a `payments_paused` window, and call `payments.replayEvents`.
- **13 launch:** run `sandbox.nightly.test.ts` with `SANDBOX_PAYMENT_API_KEY`, `SANDBOX_BANK_CODE` and `SANDBOX_ACCOUNT_NUMBER`. Turn automatic payouts off at the partner: the worker checks when it starts and each night, and pauses payments if they are on. Put money in the fee float before the first deal; without it a renter's own refund can't be sent in full.

### Not tested here

- The real partner. Its API reference couldn't be opened, so the adapter is tested only against a local stand-in for the shapes we assumed (G-106).
- Real cases, plans and email. Tests stand in for them.
- The specification wasn't available, only the prompt. `FR-11.1` to `FR-11.6` and `FR-13.1` to `FR-13.6` are matched by topic. `R16` is claimed by no test, because its text is nowhere to be read. **Check them against the specification.**

## 04. Versioned terms and itemised fees

**Built.** The fee engine, frozen terms versions, landlord approval with the 36-hour hold, renter agreement, changes, declines, renter proposals, the agreement PDF, and each role's view of the money. The code is in `src/modules/terms/`, and the views are in `src/policies/terms-view.ts`.

**Port bound.** `terms`. Accepting a bid now works in the running app. Approval still fails with `PAYOUT_ACCOUNT_REQUIRED` until 05 binds `payoutAccounts`.

**Contracts changed (all additive).** `DealPort.parties`; `TermsPort.proposal`; optional dates and `proposedBy` on `TermsView`; the line code `fee_vat`, which nothing uses unless Q22 puts VAT on top; the events below. `Config.getEntry` also returns the date a value took effect. `GET /v1/deals/{id}` has `money` and `terms.proposed_version`.

**Events emitted.** `terms.version_created`, `terms.pending_approval`, `terms.changed`, `payment.due`. Only the first has an amount, and it never leaves the server.

**Job.** `terms.agreements_waiting`, every 5 minutes, makes any agreement whose job was lost. Normally `terms.version_created` starts it.

**Migration.** `0004_terms.sql` adds two indexes, three checks and the trigger `frozen_terms`. The note in the file says how to undo it.

**Config keys and environment keys added.** None.

**Metrics and alerts.** `kribb_terms_events_total` and `kribb_terms_agreements_waiting`, with rules in `ops/alerts.yml`.

**New gaps.** G-98 to G-105. **G-98 blocks launch.** G-99, G-100 and G-101 need an answer.

### What other prompts need to know

- **05 payments:** read `terms.agreed(dealId)` and charge its `renterTotal`. It is null whenever nothing may be paid, including after a change the renter hasn't agreed to. A proposal doesn't affect it. Pay out `landlordNet`, `agentNet` and `kribbTotal`; they add up to `renterTotal`. A landlord's cost is a negative line. When `pay_by` passes, release the hold: nothing here does.
- **06 cases:** `terms.get(dealId, version)` returns any version with its `configSnapshot`. Don't show the snapshot to the parties.
- **07 plans:** `planFor` and `directFeeBps` are asked when each version is made. Never call this module when a plan changes.
- **10 notifications:** `terms.pending_approval` goes to the landlord once the agreement exists. `payment.due` goes to the renter.
- **12 console:** warn before setting `fees.commission_cap_bps` below the commission of live mandates (G-104).
- **Q22:** VAT on top is a change to `extraLines` in `src/open-policies/fee-vat.ts` and nothing else. Use the code `fee_vat`, positive for the renter and negative for the landlord.
- **App:** `PUT /v1/deals/{id}/terms` needs `If-Match` with the deal's version. `agreement` is null for a few seconds after a version is made; approving or agreeing in that time gives `STATE_CHANGED`.

### Not tested here

- Real payout accounts, payments and plans. Tests stand in for them.
- The specification wasn't available, only the prompt. `FR-9.6`, `FR-9.9`, `FR-9.10` and `FR-11.2` are matched by topic. **Check them against the specification.**

## 03. Deal room: mandates, bids and inspections

**Built.** Mandate applications, invitations, offers, extensions and endings; deals, chat with contact details hidden, and a view for each role; offers and counters; free times, visit requests, answers, no-shows, calendar files, the agenda and free times for agents. The code is in `src/modules/deal-room/`.

**Ports bound.** `mandates`, `inspections`, `deals`.

**Contracts changed (all additive).** `IdentityPort.inspectionHours` and `agentAreas`; `ListingPort.summaries`, `seekingAgent`, `approximateLocation`, `lockForMandate` and `setShowingMode`; `ListingForDeal.pauseReason`; `DealPort.messagesForCase`; `InspectionPort.forViewer`; the events below. The state machine has a second T1 row, `lead_contacted`, for `openFromLead`. `patchDeal` in `src/domain/deal/transition-deal.ts` writes every deal field except the status.

**Events emitted.** `mandate.applied`, `.shortlisted`, `.offered`, `.answered`, `.not_chosen`, `.started`, `.extended`, `.expiring`, `.ended`; `bid.created`, `.accepted`, `.withdrawn`, `.expired`, `.expiring`; `inspection.requested`, `.suggested`, `.confirmed`, `.declined`, `.rescheduled`, `.cancelled`, `.lapsed`, `.completed`, `.no_show`, `.reminder`; `deal.message.created`. They carry IDs and times only: no text, amount or address. It listens to `listing.status_changed`, `entitlement.started` and `entitlement.ended`.

**Jobs (Lagos time).** `bids.expire` and `inspections.lapse` every minute; `bids.expiring_reminder`, `inspections.reminders` and `mandates.offer_lapse` every 5 minutes; `inspections.complete` every 15 minutes; `mandates.expire` 00:10.

**Migration.** `0003_deal_room.sql` adds columns, indexes and checks. Fix forward.

**Config keys added.** `mandate.max_months`, `mandate.expiry_notice_days`, `deal.chat_days_after_close`, `bid.move_in_days`, `bid.remind_hours`, `inspection.rules`. No environment keys.

**Metrics and alerts.** `kribb_mandate_events_total`, `kribb_bid_events_total`, `kribb_inspection_events_total`, `kribb_masked_messages_total`, with rules in `ops/alerts.yml`.

**New gaps.** G-82 to G-97. G-83, G-93, G-94, G-95 and G-97 need an answer.

### What other prompts need to know

- **04 terms:** bind `terms`. **Until then, accepting a bid fails and changes nothing.** `buildForDeal(dealId, 'system', tx)` runs in the transaction that accepts the bid, after the deal has moved to `TERMS_PENDING_LANDLORD`. Read the price from `deals.acceptedBid`. Ask `mandates.forDeal` for the commission line: null means there is none (E7).
- **05 payments:** use `inspections.hasConfirmedOnDeal` for G-37. Phone numbers appear in `GET /v1/deals/{id}` by status alone, so there is nothing to switch on. When you hold or let a home, the other deals follow `listing.status_changed`.
- **06 cases:** `deals.messagesForCase` returns the original text of hidden messages. Call it only for staff on that case, and audit it.
- **07 plans:** emit `entitlement.started` and `entitlement.ended`. They reorder a pass holder's open deals.
- **08 agent CRM:** `deals.openFromLead` doesn't ask whether the renter agreed to be contacted. Check that first.
- **10 notifications:** no event has an address. Ask `inspections.forViewer(id, userId)` when you send, and use its `addressLine` only if it isn't null.
- **11 privacy:** this module holds pitches, notes, reasons and messages, with the originals of hidden ones encrypted. Deleting old chats is yours (G-89).
- **App:** a visit moved by the host needs the host's confirmation again (G-93). `If-Match` is optional on accept, proceed and pass.

### Not tested here

- Real terms, plans, payments and cases. Tests stand in for them.
- Load on the free-times and deal pages.

## 02. Listings, review and discovery

**Built.** Drafts, photos, video, documents, submission, review, versions, availability, pause and archive, agent edits and undo, live limits, feed, search, map, home detail, share links and the public preview, saved homes and searches with alerts, reports, and hourly statistics. The code is in `src/modules/listings/`. Uploads now read HEIC and make WebP sizes.

**Ports bound.** `listings`.

**Contracts changed (all additive).** `ListingPort.mandateChanged`, `SponsoredPort.boostedIds`, `DealPort.openOnListing`, `IdentityPort.preferences` (with `RenterPreferences`), `VideoProvider.remove`, `VideoEvent`, and the events below. The defaults answer "none" for each.

**Events emitted.** `listing.published`, `listing.status_changed`, `listing.approved`, `listing.changes_requested`, `listing.availability_check`, `listing.edited_by_agent`, `listing.reported`, `saved_search.match`, `early_access.new_home`. `media.ready` comes from the upload service. Internal: `listing.geocode_requested`, `listing.early_access_ended`, `video.discarded`.

**Jobs (Lagos time).** `listings.freshness` 08:00; `saved_searches.daily` 18:00; `listings.early_access_release` every 5 minutes; `stats.rollup` hourly; `listings.locate_waiting` hourly at :20, for addresses saved while maps were down. `saved_searches.instant` runs on `listing.published`.

**Migration.** `0002_listings.sql` adds columns, indexes, checks and three tables (`listing_documents`, `listing_activity`, `saved_search_matches`). Fix forward.

**Config keys added.** `listing.max_photos`, `listing.similar`, `listing.max_saved_searches`, `listing.review_hours`, `listing.public_pin_offset_m`, `listing.features`.

**Environment keys added.** `MAPS_API_KEY`, `MAPS_GEOCODE_URL`, `MAPS_PLACES_URL`, `VIDEO_TOKEN_ID`, `VIDEO_TOKEN_SECRET`, `VIDEO_WEBHOOK_SECRET`, `VIDEO_BASE_URL`. Production needs the maps key and the video token.

**New dependency.** `heic-decode`, because `sharp` can't read iPhone photos. It uses `libheif-js`, which is LGPL-3.0. **Check that this suits you.**

**Metrics and alerts.** `kribb_listing_transitions_total`, `kribb_listing_reports_total`, `kribb_listing_reviews_overdue`, `kribb_media_total`, with rules in `ops/alerts.yml`.

**Performance.** With 10,000 live homes every search, map and detail target is met. Times and query plans are in `docs/performance/listings.md`.

**New gaps.** G-66 to G-81.

### What other prompts need to know

- **03 mandates and deals:** in the transaction that starts, changes or ends a mandate, call `listings.mandateChanged(id, tx)`, and `goLiveIfApproved(id, tx)` when it starts. Prices in search depend on it. On `listing.status_changed` to `archived`, `rejected` or `let`, close the open deals (T30). With reason `report`, mark deals before payment as held (E21), also when `from` and `to` are the same (G-71). Implement `deals.openOnListing`. Statistics count `question_asked`, `inspection_requested` and `offer_made` from `deal.state_changed`.
- **04, 05:** `hold`, `releaseHold`, `markUnavailable` and `markLet` are safe to repeat for the same deal and throw `LISTING_HELD` for another. The total shown in search is a guide: your terms decide what is charged.
- **07 plans:** bind `sponsored.boostedIds`. Call `pauseOverLimit` and `resumePlanPaused` with the new limit in the same transaction as the plan change. `can(userId, 'early_access')` and `'fast_listing_review'` are asked on every request, so nothing needs clearing.
- **08 agent CRM:** add agent metrics as a job of your own: a job name has one handler, and `stats.rollup` is taken.
- **10 notifications:** before sending `early_access.new_home` or `saved_search.match`, ask `listings.isVisibleTo` again. A pass may have ended or the home gone. Put no address in a message.
- **11 privacy:** this module holds saved homes, saved and recent searches, reports, and the edit log of landlords and agents, all by user ID. `listing_activity` holds no user ID and is emptied after 7 days.
- **12 console:** open a document at `/v1/ops/verifications/{check_id}`. Approving a listing needs `If-Match`, and its documents and the landlord's identity approved first.
- **App:** send the file, then name it (G-75). Always label `sponsored: true`. Keep the filters the same when sending a cursor.

### Not tested here

- The maps and video adapters against the real providers. They are tested against a local server, from the public documents.
- Real inspections, mandates, plans and boosts. Tests stand in for them until 03 and 07.
- Photos ready within 30 seconds under load.
- The specification wasn't available, only the prompt. `FR-3.x` to `FR-7.x` tags in test titles are matched by topic. **Check them against the specification.**

## 01. Sign-in, profiles and verification

**Built.** Phone sign-in, sessions, roles and mode switch, step-up, number change, "This wasn't me", profiles and preferences, public agent pages, identity, LASRERA and document checks, staff sign-in, and the SMS and identity provider adapters. The code is in `src/modules/auth/`.

**Ports bound.** `sessions`, `identity`, `verification`.

**Contracts changed (all additive).** `IdentityProvider.getResult` and `IdentityResult`; an optional second argument on `SessionPort.verify`; the events below. `UploadService.complete` takes an optional `purpose`. Outside production, the default `payoutAccounts.freezeChanges` now logs instead of throwing, so number changes can be tried before 05 exists. In production it still fails, and the whole number change is undone with it.

**Events emitted.** `user.role_added`, `user.badge_changed`, `renter_preferences.updated`, `security.new_device`, `security.session_revoked`, `security.number_changed`, `security.number_change_failed`, `security.case_needed`, `verification.updated`, `verification.expiring`, `verification.ready_to_start`. Internal: `verification.start_queued`, `verification.callback_received`, `staff.password_reset_requested`.

**Job.** `lasrera.expiry`, daily at 07:00 Lagos.

**Migration.** `0001_auth.sql` only adds columns, indexes and two tables (`core.sign_in_limits`, `ops.staff_password_resets`). Fix forward.

**Environment keys added.** `AUTH_SIGNING_KEY`, `AUTH_PREVIOUS_SIGNING_KEY`, `PUBLIC_WEB_URL`, `PUBLIC_MEDIA_URL`, `CONSOLE_URL`, `SMS_API_KEY`, `SMS_BASE_URL`, `SMS_SENDER_ID`, `SMS_WEBHOOK_SECRET`, `IDENTITY_PARTNER_ID`, `IDENTITY_API_KEY`, `IDENTITY_BASE_URL`, `IDENTITY_CALLBACK_URL`. No business config keys.

**New gaps.** G-53 to G-65.

### What other prompts need to know

- **02 listings:** call `verification.submitDocument` with a `documentKey` from `uploads.readyKey`, and listen for `verification.updated` to go live.
- **03 mandates:** ask `verification.isVerifiedAgent(id, now)` before a new mandate (E8). Never store the answer.
- **05 payouts:** implement `freezeChanges(userId, until, reason, tx)` in the caller's transaction. A failure undoes the number change.
- **06 cases:** consume `security.case_needed`. `reason` is `not_me` or `number_change_review`; `source_id` is the challenge or the number change. Lifting a lock is yours: nothing here sets an account back to `active`.
- **10 notifications:** tell people about the `security.*` and `verification.*` events that name them in `audience`. The new-device notice must carry `challenge_id`, because "This wasn't me" needs it. The email adapter must know the template `staff_password_reset` (`link`, `minutes`).
- **11 privacy:** `identity.anonymise` erases what this module holds. Purging old `otp_challenges` and exporting this module's data are yours. An agent's old photo stays in the public bucket under its upload ID.
- **12 console:** the first admin is a row in `ops.staff_users` with an email, the role `admin` and status `active`. They set a password through "forgot password" and enrol an authenticator at first sign-in.
- **App:** run one refresh at a time, and repeat a lost one with the same `Idempotency-Key`.

### Not tested here

- The SMS and identity adapters against the real providers. They are tested against a local server, from the public documents and the provider's own SDK. G-54 and G-55 list what to confirm.
- The 14.1 latency targets.
- The specification wasn't available, only the prompt. FR-1.5 is confirmed by G-20; the other `FR-1.x`, `FR-2.x` and `FR-16.4` tags in test titles are matched by topic. **Check them against the specification.**

## 00. Foundation

**Built.** Platform services, database, permissions, the deal state machine, contracts, fakes for every provider, HTTP conventions, events, streams, queues, uploads and the test kit. There is no feature behaviour: the API answers five endpoints.

**Endpoints.** `GET /v1/health`, `/v1/config`, `/v1/openapi.json`, `/v1/stream`, `/v1/deals/{id}/stream`.

**Ports bound.** None. Every port is on its default, so production refuses to start. The defaults are in `src/contracts/defaults.ts`. Sessions are a port too: until 01 binds it, no token is accepted.

**Events emitted.** `deal.state_changed` from `transitionDeal`; `upload.received` and `media.ready` from uploads.

**Config keys added** to the ones the prompt lists: `app.min_version`, `app.legal_versions`, `app.flags`. The policy placeholders for legal versions (`2026-01`) need real values before launch.

The settlement module emits `release.approved` itself, once the money side is recorded.

**New gaps.** G-40 to G-52 in `spec-gaps.md`. Read G-46 and G-49 before writing payments.

**Launch gates.** `ctx.assertLaunchGates()` returns Q1a, Q14 and Q22 until each is confirmed in config.

### Adding a module

1. Create `src/modules/<name>/index.ts` exporting a `KribbModule` and add it to `src/modules/index.ts`. `register(ctx)` binds ports, event consumers and jobs; `routes(app, ctx)` adds endpoints; `adapters()` supplies real providers.
2. Every route declares `config.access`. A POST also declares `idempotent`. A route that breaks the conventions stops the app from starting, with a message saying which rule.
3. Call `ctx.authorize()` before reading protected fields, and answer through a view from `policies/serializer.ts`.
4. Change a deal's status only through `ctx.transitionDeal()`, with the row's own facts written in the same transaction.
5. Use `kobo()`, `bps()` and the helpers in `platform/money`. Lint rejects raw arithmetic on money.
6. In tests, call `useHarness({ modules, http: true })`, control facts through `h.world` and time through `h.clock`, and run `contractTests()` on every endpoint. Start titles with the spec IDs, and add new IDs to `docs/spec-ids.json`.
7. Run `pnpm openapi:generate` after changing a route. A test fails if you forget.

### Not tested here

- S3, KMS and Sentry against the real services. Their code is exercised only up to the call. ClamAV is tested against a stand-in socket.
- The 14.1 latency targets. There is no feature endpoint to measure yet.

### Outside this scope

- `ops/alerts.yml` holds alert rules, but nothing loads them until the deployment prompt sets up monitoring.
- Spec IDs named in the prompt that depend on a later module are listed under `later` in `spec-ids.json`, each with the reason.

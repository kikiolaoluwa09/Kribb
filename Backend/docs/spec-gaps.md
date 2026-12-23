# Spec gaps

Places where the spec contradicts itself or says nothing, and what the code does instead. Cite the `G-` number in code and tests. `E`, `R`, `FR` and error codes are the spec's own.

## Settled before the build

| Gap | Spec | Problem | Build this |
|---|---|---|---|
| G-01 | R3, 6.4 T21 | R3 needs both confirmations, but the state machine also lets a case decision release money without them. | Build both routes behind one `canRelease()` predicate. A case-decision release that lacks either confirmation always needs a case lead's second approval, whatever the amount (`release.case_decision_second_check_without_both_confirmations=true`). |
| G-02 | R3, 6.4 | "No open case" is undefined, although a decided case stays un-closed through its 7-day review window. | A case blocks release while it is `awaiting_reply`, `evidence_requested` or `ready_to_decide`, or while a decision awaits second approval. `decided` and later statuses don't block: the decision stands meanwhile (FR-14.5). |
| G-03 | FR-12.3, 6.4 T19 | The day-4 case leaves the deal in AWAITING_MOVE_IN_CONFIRMATION, but decisions are only defined from DISPUTED. | Allow case decisions from that state too (T32, T33). If the missing confirmation arrives and no party has added evidence or messages, the system closes the `move_in_unconfirmed` case with an audit row and re-evaluates release. Otherwise staff decide. |
| G-04 | 6.1, 6.4 T20 | No transition for a cancellation that the case team refuses. | T29 returns the deal to FUNDED, or to AWAITING_MOVE_IN_CONFIRMATION if the move-in date has arrived. A landlord's own request counts as backing out and goes straight to a full refund; a renter's request needs the landlord's agreement or a case. |
| G-05 | 6.4 T28, 7.6 | SETTLEMENT_EXCEPTION has no exit and is missing from the `one_held_deal` index, so a second renter could pay for the same home. | Added to the index. T31 returns the deal to `exception_from_status` when finance ops resolves it under maker-checker. |
| G-06 | 7.5 | CLOSED_BEFORE_PAYMENT and PARTIALLY_REFUNDED are in the enum with no transition. | T30 closes open pre-approval deals as CLOSED_BEFORE_PAYMENT when their listing is let, rejected or archived. PARTIALLY_REFUNDED stays reserved and unreachable, because v1 decisions are full refund or release only (FR-14.4). |
| G-07 | E12, 6.4 | No transition for a refund decided after SETTLED. | The deal stays SETTLED. The refund and the recovery are separate records, driven by the open-question Q14 policy. |
| G-08 | E3, FR-11.2 | E3 accepts late money "if the listing is still held for this renter", but expiry releases the hold. | A payment the partner reports as `processing` at pay-by keeps the deal in PAYMENT_PROCESSING and the listing held, so its later confirmation is accepted. Once the deal is PAYMENT_EXPIRED, any money that arrives is refunded in full and the state doesn't change. |
| G-09 | 6.4 T10, T11 | Starting a bank transfer moves the deal to PAYMENT_PROCESSING, so an account nobody pays into would block expiry for ever. | Only partner-reported `processing` counts as payment in progress. At pay-by, poll the partner once; if the payment is still `awaiting_transfer`, expire the payment and the deal (T14). |
| G-10 | 6.4 T8, T9 | Unclear whether changed terms restart the 36 hours, and what "last agreed version" means if the renter never agreed one. | `pay_by` doesn't move (`deal.terms_change_restarts_pay_by=false`). If nothing was agreed yet, declining returns to the last landlord-approved version. |
| G-11 | E25 | E25 has the renter proposing terms, but no endpoint lets them. | Implied endpoints: `POST /v1/deals/{id}/terms/proposals` (renter; annual rent and move-in date only) and `POST /v1/deals/{id}/terms/{version}/reject` (landlord). The agreed version stays payable while a proposal is pending. |
| G-12 | 6.4 T2, T5 | If a listing is not open to offers there is no way to reach agreed terms. | Accept a bid that exactly equals the listed rent; reject any other with `VALIDATION_FAILED`. |
| G-13 | W3, 5.2 | A listing approved but "waiting for an agent" has no state. | It stays `in_review` with `approved_at` set. Agents can apply (5.2 allows in-review listings). It goes `live` when a mandate becomes active or the landlord chooses to let it directly. |
| G-14 | FR-4.1 vs 6.4 | FR-4.1 lists an `in_deal` state and omits `rejected`, `on_hold` and `unavailable`. | Section 6.4 wins. |
| G-15 | 10.2, 5.3 | Bachs charges for collection and payouts. In a pooled balance, paying out all ₦2,788,000 after a ₦2,000 collection fee would take ₦2,000 from another deal's money. | Landlord and agent amounts are never reduced. Kribb funds a fee float (`kribb:fee_float`) and books partner fees as its own expense. Kribb's own transfer goes last and waits if sending it would leave the partner balance below all money still owed to others. |
| G-16 | 6.3, 7.3 | Payout idempotency uses `transfer_id`, but no transfers table exists. | Added `money.transfers`, one row per release and recipient role. |
| G-17 | 7.6, 10.2 | `partner_events` blocks UPDATE yet has a `processed_at` column. Storing unverified calls there would also let a forged call take a real event's id, so the genuine one is dropped as a duplicate. | Processing status lives in `money.partner_event_processing`. Unverified or stale calls go to `money.rejected_webhooks`. |
| G-18 | R14 vs 7.3 | Refunds are "never edited" yet carry a status. | Money fields are immutable by trigger. Only status, partner reference and dates move, forward only, each with an audit row. |
| G-19 | 7.3 vs 12.2 | `phone_e164` is plaintext in the SQL, but 12.2 requires an encrypted column plus a hashed lookup. | Replaced by `phone_enc` and `phone_hash` everywhere a phone is stored. |
| G-20 | 7.3, FR-1.5 | `cases.deal_id` is NOT NULL, but security cases have no deal. | Nullable for `kind='security'`, which must then carry `subject_user_id`. |
| G-21 | 7.3, 9.2 | Behaviour in the spec needs tables or columns that the SQL lacks (journals, outbox, idempotency keys, holidays, staff sessions, receipts, cancellations and more). | Added in the foundation schema, each marked `G-21`. |
| G-22 | 8.3 | Several screens and rules have no endpoint in 8.3. | Added and marked "implied" in the prompt that owns them. Keep the paths unless the app team has already chosen others. |
| G-23 | 7.5 vs 11.1 | The event table uses categories `requests`, `leads`, `account` and `money`, which are missing from the enum. | Enum extended with `requests`, `leads` and `account`. `money` is only the inbox filter over `payments` and `payouts`. |
| G-24 | 11.1 vs 11.2 | The payout example text puts an amount and account digits in one SMS, which 11.2 forbids. | The push keeps both. The SMS drops the account digits. |
| G-25 | 8.4 vs 16.5 | The FUNDED sample shows a masked phone, but the acceptance test says full numbers. | The acceptance test wins: `phone` is full once payment is confirmed. In-app calls still use the masked line. |
| G-26 | 6.4 vs A12 | A12 pauses a boost, but boosts have no paused state. | Added `paused`; `ends_at` doesn't move, so the time is lost and credits aren't refunded (A12). |
| G-27 | R17, 5.2 | A first payout account also waits 48 hours, so a landlord who adds one at approval time is blocked. An agent may have none at release. | The wait applies to first accounts too; tell the landlord early. A payout with no active account stays `pending_release` and is sent when one activates. |
| G-28 | 5.3 | Agent Plus and Premium prices and limits are marked "Unknown", and boost packs are placeholders. | Seed them disabled, so `GET /v1/plans` hides them. The 15 Dec revenue model has candidates: agent Plus ₦5,000/₦50,000 with 25 listings, agent Premium ₦45,000/₦450,000 with no limit. |
| G-29 | 4.3 vs 8.3 | The matrix lets every role browse, but discovery endpoints are renter-only. | Follow 8.3. An account can add the renter role; staff use the console. |
| G-30 | 8.1, 10.4, 10.5 | Two webhook path styles; and a 5-minute age limit that would reject partner retries and operator replays if it used the event's creation time. | Use the 10.4 paths. Apply the age limit to the delivery's signature timestamp. A replay reads the stored event and skips the HTTP check. |
| G-31 | 7.3 vs 10.2 | Two names for the held account. | `held:deal:<id>`. |
| G-32 | FR-12.3, 11.1 | "Day 4" is not anchored. | Day n is `move_in_on` + n in Lagos time. Late reminders go on days 1 to 3 at 09:00; the case opens on day 4 at 09:00. |
| G-33 | R6, Q11 | Commission is 10% paid by the renter. The Lagos tenancy bill passed on 4 Dec 2026 and awaiting assent would cap it at 5%, paid by whoever hired the agent. Kribb's revenue model already plans for that. | Build 10% renter-paid. Rate, payer and an optional legal cap (`fees.commission_cap_bps`, seeded null) are config with an effective date, so the change needs no code. Commission paid by the landlord is a tested path. |
| G-34 | FR-14.5 | A decision moves money at once although it can be reviewed for 7 days, and no deadline is set for the review. | As written. `case.decision_hold_days` (seeded 0) can hold the money until the review window ends. The review target is 5 working days, `case.review_decide_working_days`. |
| G-35 | R7, 5.3 | Unclear which plan sets the direct fee if the landlord's plan changes mid-deal. | The plan and rates in force when that terms version is created. |
| G-36 | R8 | Every line needs a refundability value, but none are given. | Before release every line is refundable in full by a refund decision. `refundable` describes what happens after move-in: true for `caution_deposit`, false for the rest. |
| G-37 | R10, FR-6.4 | A renter can offer and pay without inspecting. Under R10 they would then pay and never receive the address. | `deal.require_confirmed_inspection_before_payment=true`: payment start returns `VALIDATION_FAILED` with `fields.inspection="required"` until an inspection on the deal is confirmed or completed. |
| G-38 | A20 | Buying a different tier in the same family while one is active is undefined. | Same plan: extend from the current end. Higher plan: start now and move the unused lower-plan time to after it. Lower plan: start when the current one ends. |
| G-39 | FR-14.5 | A review may turn a refund into a release after the renter already has the money back. | Record the outcome, move no money automatically and open a finance task. `case.decision_hold_days` avoids this case entirely. |

## Found while building the foundation (prompt 00)

Each choice moves no money and reveals nothing. "For" names the work that has to act on it.

| Gap | Spec | Problem | What is built | For |
|---|---|---|---|---|
| G-40 | 5.3 | The plan price and limit table was not supplied. | Every paid plan is seeded disabled, with no price. The Free default allows one live listing and the tightest limits. | Plans: seed the real table |
| G-41 | 11.1 | The full event list was not supplied. | `contracts/events.ts` holds the 20 named events and `upload.received`. Adding one is additive. | Every module |
| G-42 | 9.x | Uploads need a record between "URL issued" and "file accepted", and no table has one. | Added `ops.uploads` and the internal event `upload.received`. | – |
| G-43 | 6.4 | Some guards need facts the given ports can't supply: a *completed* inspection (T3), the bid being accepted (T5), the written decision (T20–T22, T32, T33), the two-person approval (T31). | Added `InspectionPort.hasCompletedOnDeal`, `DealPort.getBid`, `CasePort.getDecision` and `ApprovalPort`. Until bound they answer "no" or throw. | The modules that bind these ports |
| G-44 | E21 | It isn't said how a deal held for a report should respond. | `held_for_report_at` blocks approval (T6) and payment start (T10) with `STATE_CHANGED` and `details.held_for_report`. | Listings, terms, payments |
| G-45 | 7.3 | Several status columns (payments, payouts, bids, inspections, mandate applications and others) have no agreed list of values. | Deals and listings are constrained; the others are plain text. | The owning module adds the CHECK |
| G-46 | 6.4 T28, 7.6 | `REFUND_PENDING` is not in `one_held_deal`, so the home can be taken by a new renter while the refund runs. If the ledger then fails to match, T28 would hold it twice. | The database refuses T28 with `LISTING_HELD` and the deal stays in `REFUND_PENDING`. No money moves, but **the mismatch must be raised some other way**. | Payments: catch this and alert finance |
| G-47 | 7.3 | `money.payments.payer_id` is NOT NULL, but unmatched money may have no known payer. | Left as given. | Payments: hold it in the ledger, or relax the column |
| G-48 | E23 | "Overlapped" needs a start, and `effectiveDeadline(at)` has none. | Without `from`, only a window covering the deadline (or one that the extension runs into) counts. Pass `from` to count every window in the period. | Callers with a known start |
| G-49 | G-18 | Refund status should move forward only. The given trigger protects the money fields, not the order of statuses. | Left as given. A `failed` refund set back to `pending` would skip the limit check. | Payments: retry with a new refund row, never by reviving a failed one |
| G-50 | 4.4 | Nothing says who sets `deal_participants.access_ended_at` when a mandate ends. | The column is honoured on every read and stream event. | Mandates: set it in the transaction that ends the mandate, unless the agent hosted an inspection |
| G-51 | A9 | Muslim public holidays are announced shortly beforehand, so they can't be seeded. | Fixed-date and Easter holidays are seeded to the end of 2028. | Staff add the rest as announced |
| G-52 | 7.3 | Columns that point at more than one table (`subject_id`, `entity_id` and similar) can't have a foreign key. | Left without one. | – |

## Found while building sign-in and verification (prompt 01)

| Gap | Spec | Problem | What is built | For |
|---|---|---|---|---|
| G-53 | FR-1.5 | Whoever asks for a code is given its challenge ID, so the ID alone doesn't prove a report is genuine: a stranger could ask for a code to your number, then lock you out. | A report acts only if that challenge led to a sign-in or number change in the last 7 days, or if the caller also sends the code from the message. The answer is the same either way. A code sent to a *new* number gives its holder no say over the account. | App: send `code` from the message link when it is there |
| G-54 | 10.4 | The identity provider's callback signature covers only the time and our partner ID, not the body. Public sources disagree about result code 1210. | The callback is only a nudge: the worker asks the provider for the result over its own connection. Only codes 0810 and 0820 approve; any code not on the list is a refusal. **Confirm both in the provider's sandbox before launch.** | Launch |
| G-55 | 10.4 | The SMS provider's delivery reports carry no signing time, and its public documents don't settle the report's field names, status words or which secret signs it. | Reports older than 24 hours by their send time are refused. The only effect of a report is to offer a voice call. **Confirm the fields in a sandbox before launch.** | Launch |
| G-56 | 8.3 | Some behaviour has no endpoint: the licence upload link, one check with its document, and resetting a lost authenticator. | Added, marked implied: `POST /v1/verifications/lasrera/document-url`, `GET /v1/ops/verifications/{id}`, `POST /v1/ops/auth/totp-resets` and `/{id}/approve`. | – |
| G-57 | F2 | Nothing says what happens if someone changes their name after an identity check. | Names are fixed while the check is in force, because payouts are matched against them. | Support: a legal name change needs a process |
| G-58 | 7.3 | Landlords set an inspection gap too, but the only column for it is on `agent_profiles`. | A landlord gets a row there that is never shown. | Inspections: read the gap from there for both |
| G-59 | 8.3 | A number change with no identity check on file goes to `manual_review`, but no endpoint decides it. | It stays there, nothing changes, and `security.case_needed` (`number_change_review`) is emitted. The person can start again. | Cases or staff console: decide it |
| G-60 | F1 | A selfie match can fail because the new number already has an account. | The person is told only that it failed, with no reason. The reason is kept in `number_changes`. | – |
| G-61 | F2 | The document may show a different name from the profile. | Every part of the profile's first and last name must be on the document, in any order. Otherwise `name_mismatch`. The legal name is compared and dropped. | – |
| G-62 | F2 | No limit is given on identity checks, which cost money. | Five a day for one person, then `RATE_LIMITED`. | – |
| G-63 | 9.4 | A lost-authenticator reset would let anyone who knows the password enrol their own phone first. | Approval clears the password too, and emails a reset link. The two admins must differ, neither may be the subject, and a request lapses after 24 hours. | – |
| G-64 | 9.1 | It isn't said how long old refresh tokens are remembered. | The last 200 for each session. An older one is refused but raises no alert. | – |
| G-65 | R10 | An agent could put a phone number or link in "About". | Refused as `VALIDATION_FAILED`. | – |

## Found while building listings and discovery (prompt 02)

| Gap | Spec | Problem | What is built | For |
|---|---|---|---|---|
| G-66 | FR-3.1 | The feature catalogue is named but not listed. | 20 codes in `listing.features`, served by `/v1/config`. | Product: confirm the list |
| G-67 | R10 | Street search could give a home away: searching "1 Admiralty Way", "2 Admiralty Way" would find its number. | Only the words of the street and estate are searchable. Numbers and unit names are dropped, and a title or description that repeats the address is refused. | – |
| G-68 | FR-4.6 | It isn't said whether a held home counts against the live limit. | It does, along with one that is unavailable, because it comes back live if the deal falls through. | Plans |
| G-69 | FR-4.6 | Nothing says what happens if a listing is approved when the plan is full. | It is approved but paused with reason `plan_limit`. Its early access starts when it first goes live. | – |
| G-70 | 4.3 | Agency owners act on their team's listings, but sharing arrives with team seats. | Only the agent named in the mandate has access. | Plans (07) |
| G-71 | E21 | A home reported while held has no allowed transition, and moving it would break its deal. | The status stays, `pause_reason` becomes `report`, and `listing.status_changed` is emitted with the same status and reason `report`. When the hold ends the home is paused, not live. Approving it clears the report. | Deals (03): treat that event as a report |
| G-72 | FR-5.4 | It isn't said what happens to boosted homes beyond the 1 in 5. | They stay where the sort puts them, with `sponsored: false`, because paying gained them nothing. A search with one result never shows it as sponsored. Similar homes, picks and the map carry no paid placement. | Plans (07): say so when selling a boost |
| G-73 | FR-4.2 | Only rent, address and documents are named as sending a live listing back for review. | Moving the pin or area counts as the address. Title, rooms, deposit and showing mode don't, and are kept as a new version. Rent and address can't change while a home is held. | – |
| G-74 | 8.3 | Some behaviour has no endpoint. | Added, marked implied: `GET /v1/ops/listings/{id}`, `POST /v1/ops/listings/{id}/dismiss-reports`, `GET /v1/search/recent`. | Console, app |
| G-75 | FR-3.2 | Nothing says how the server learns that a photo or document has been sent. | Naming it does it: a photo in `media/order`, a document in `documents`. A video reports itself. At most 30 photos. | App |
| G-76 | FR-3.5 | A listing can lose a check while it is live, for example when an identity check lapses. | The label and the search filter drop it at once. The listing stays live. | Operations: decide if it should pause |
| G-77 | FR-8.x | A live listing shown by an agent can outlive the mandate. | It stays live, without the agent or their commission. | Mandates (03) |
| G-78 | FR-6.1 | "Nearby" places measured from the home would help find it. | Measured from the public pin and rounded to 50 m. | – |
| G-79 | FR-5.6 | A saved home that is paused may have edits nobody has reviewed. | Saved homes are shown from the published version. | – |
| G-80 | FR-4.4 | "Views" and "enquiries" aren't defined. | One view a day for each renter, counted under a one-way code. A deal's first question or visit request is one enquiry, and its first offer one offer. | – |
| G-81 | FR-5.7 | Daily alerts could make a pass holder miss the head start they paid for. | During early access they are told at once, whichever mode they chose, and not again later. | Notifications (10) |

## Found while building the deal room (prompt 03)

| Gap | Spec | Problem | What is built | For |
|---|---|---|---|---|
| G-82 | FR-8.2, FR-8.3 | An agent has one application for each home, but a landlord may want to ask again after an offer lapsed or was declined. | An invitation reuses the application. The agent can't apply a second time. | – |
| G-83 | FR-9.2 | It isn't said whether a newly appointed agent joins deals that are already open. | They don't. They join deals opened from then on. | Product: confirm |
| G-84 | 6.4 | The end date of a mandate could be its last day or the day after it. | It is the last day. Every check goes by date, so it ends at midnight in Lagos even if the job is late. | – |
| G-85 | 4.3 | The permission table says who may accept an offer, but not that a renter accepts a counter. | A row of its own, `counter.accept`: renters only. An agent gets `ONLY_LANDLORD_ACCEPTS` for any bid. | – |
| G-86 | FR-8.7 | "Hosted a completed inspection before the end" depends on a job that runs up to an hour or more later. | A confirmed visit that finished before the mandate did counts, unless someone reported a no-show. `MandatePort.forDeal` works it out from the records each time. | Terms (04) |
| G-87 | E7 | Nothing says who answers visits when the agent leaves. | The landlord. A confirmed visit stays confirmed. | – |
| G-88 | 8.7 | `BID_NOT_ACTIVE` and `OFFER_EXPIRED` both describe an expired bid. | Always `OFFER_EXPIRED` once the time has passed, before the job and after it. `BID_NOT_ACTIVE` is for the rest. | App |
| G-89 | FR-9.8 | Chat stays readable for 90 days after a pass, but other endings aren't mentioned. | The same for every deal closed without a payment. Then the messages answer `NOT_FOUND`. The rows are kept. | Privacy (11): delete them |
| G-90 | E21 | "Forward steps" aren't listed. | Offers, accepting, going ahead, and asking for, confirming, suggesting or moving a visit. Leaving, cancelling, declining and talking still work. The listing is asked too, so there is no moment before the event arrives. | – |
| G-91 | FR-9.6 | A determined person can always find a way round masking, for example by splitting a number over two messages. | Runs of 10 or more digits are hidden, in figures, words or other scripts. Prices, dates and times are left. Pitches, notes and reasons are masked too, and there the original isn't kept. | Operations: watch `kribb_masked_messages_total` |
| G-92 | R22 | Nothing says what happens when a host has set no hours. | No free times, so no visits can be booked. | App: ask hosts for their hours |
| G-93 | FR-10.4 | A visit moved by the host goes back to `requested`, and the host is also the one who confirms it. | Built as written. To ask the renter to agree to a time, the host suggests one. | Product: confirm |
| G-94 | FR-10.5 | It isn't said who may report a no-show, or what it does to the address. | Each side can only say that the other didn't come, from the start until an hour after the end. The renter still sees the address, because the visit was confirmed. The visit doesn't count as completed. | Product: confirm |
| G-95 | A18 | "18:00 the day before, or 2 hours after the request if sooner" would, read literally, always give 2 hours. | 18:00 the day before, unless that is less than 2 hours away or already gone. Then 2 hours after the request. | Product: confirm |
| G-96 | 8.3 | `near` in `GET /v1/me/free-times` isn't defined. | A moment in time. The answer is the agent's six closest free times within a week of it. | App |
| G-97 | 16.x | The text of R11 and R24, W2, W3 and the FR-8 to FR-10 items wasn't available, only their numbers. | Test titles carry them by topic: R11 on one mandate for each home, R24 on the rules for a bid's date and reply time. **Check them against the specification.** | Owner |

## Found while building terms and fees (prompt 04)

| Gap | Spec | Problem | What is built | For |
|---|---|---|---|---|
| G-98 | 6.3, R10 | The wording of the tenancy agreement wasn't supplied. Both parties open the same document before payment, and a renter may not have earned the address yet. | The PDF has the terms, the renter's total, the dates, the home's title and its area. It has no address, no surname and no landlord fee, and first names only for people who show theirs. **It isn't a signed tenancy agreement. A lawyer needs to supply the text, and someone must decide when a copy with full names and the address is issued.** | Owner, before launch |
| G-99 | 7.3 | `tenancy_end` has no rule. | One year from the move-in date, less a day, because the rent is annual. | Product: confirm |
| G-100 | 6.4 T9 | If the renter declines the first approved terms, there is no version to go back to. T4 doesn't let them pass on the home from there either. | Refused with `STATE_CHANGED` (`terms: nothing_to_return_to`). The renter can propose other terms, or let the time to pay run out. | Product: decide if a renter may walk away after approval |
| G-101 | 6.4 T7 | A landlord who changes the terms before approving them sends the deal back to negotiating, but nothing says how the renter answers. | The changed terms are kept as a version that nobody can approve. The price is agreed again with an offer or a counter, which makes the next version. A deposit set this way carries over. | Product: should the change also put a counter on the table? |
| G-102 | E25 | It isn't said whether a renter who proposed terms has already agreed to them. | They haven't. Once the landlord approves, the renter agrees to that version before paying. Until they do, the old one can't be paid. | App |
| G-103 | R23, G-12 | It isn't said whether the 75% floor covers changes made after a price is accepted. | It does, for both sides, and so do the limits on the move-in date. A home not open to offers can't leave its listed rent. The landlord may change the deposit freely; the renter must agree to it. | – |
| G-104 | G-33 | The cap can fall below the commission of mandates that already exist. | No new terms can be built on those deals, so accepting an offer fails and changes nothing. The log and the `CommissionAboveCap` alert say why. | Operations: agree new mandates before setting a cap |
| G-105 | R8 | It isn't said which lines each person sees. | The ones they pay or receive, which add up to their own total. Everyone in the deal can open the agreement, so the landlord and agent can see the renter's service fee there. | – |

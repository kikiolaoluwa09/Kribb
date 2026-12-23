# Hand-off

Newest first. Each prompt adds a section.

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

-- 0000_foundation. The first migration: the whole v1 schema.
-- Forward-fix only. Reversing it would drop customer money history, so correct a problem with a new migration.
-- `src/platform/db/schema.ts` mirrors this file; test/db/schema-drift.test.ts fails if they part ways.

-- Extensions and schemas
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;                -- added: entitlement overlap constraint
CREATE SCHEMA core; CREATE SCHEMA money; CREATE SCHEMA ops;

-- ───────────── core: identity and profiles ─────────────
CREATE TABLE core.users (
  id uuid PRIMARY KEY,
  phone_enc bytea NOT NULL,                               -- G-19: replaces plaintext phone_e164 (12.2)
  phone_hash bytea NOT NULL UNIQUE,                       -- G-19: keyed HMAC for lookup
  first_name text NOT NULL, last_name text NOT NULL,
  roles text[] NOT NULL,                                  -- any of renter, landlord, agent
  status text NOT NULL DEFAULT 'active',                  -- active|suspended|locked|pending_deletion|deleted
  email citext,
  show_first_name boolean NOT NULL DEFAULT true,
  share_usage_data boolean NOT NULL DEFAULT true,
  terms_version text NOT NULL, privacy_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
);
CREATE TABLE core.devices (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES core.users,
  platform text NOT NULL, push_token text, app_version text, created_at timestamptz NOT NULL
);
CREATE TABLE core.sessions (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES core.users,
  active_role text NOT NULL, device_id uuid REFERENCES core.devices,
  refresh_token_hash text NOT NULL, expires_at timestamptz NOT NULL,
  previous_token_hashes text[] NOT NULL DEFAULT '{}',     -- G-21: refresh reuse detection
  ip_country text,                                        -- G-21: 9.2
  revoked_at timestamptz, last_seen_at timestamptz
);
CREATE TABLE core.otp_challenges (
  id uuid PRIMARY KEY, phone_hash bytea NOT NULL,         -- G-19
  purpose text NOT NULL,                                  -- sign_in|number_change|step_up
  code_hash text NOT NULL, channel text NOT NULL,         -- sms|voice
  attempts smallint NOT NULL DEFAULT 0, expires_at timestamptz NOT NULL,
  superseded_at timestamptz, used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()           -- G-21: resend timer, 30-day purge
);
CREATE TABLE core.number_changes (                        -- G-21
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES core.users,
  new_phone_enc bytea NOT NULL, new_phone_hash bytea NOT NULL,
  status text NOT NULL,                                   -- code_pending|selfie_pending|completed|failed|manual_review
  provider_ref text, created_at timestamptz NOT NULL, completed_at timestamptz
);
CREATE TABLE core.verification_checks (
  id uuid PRIMARY KEY, subject_type text NOT NULL, subject_id uuid NOT NULL,   -- user|listing
  kind text NOT NULL,                                     -- phone|identity|lasrera|ownership|utility_bill|landlord_id|payout_name
  status text NOT NULL,                                   -- pending|approved|failed|expired
  method text, provider_ref text, failure_reason text,
  document_key text,                                      -- G-21: private bucket; never used for kind=identity
  details jsonb NOT NULL DEFAULT '{}',                    -- G-21: licence number, licence expiry
  checked_at timestamptz, expires_at timestamptz, reviewed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE core.renter_profiles (
  user_id uuid PRIMARY KEY REFERENCES core.users,
  areas text[] NOT NULL DEFAULT '{}', budget_min bigint, budget_max bigint,
  bedrooms smallint[], move_in_from date, share_with_agents boolean NOT NULL DEFAULT true
);
CREATE TABLE core.areas (
  id uuid PRIMARY KEY, name text NOT NULL, lga text NOT NULL, boundary geography(MultiPolygon)
);
CREATE TABLE core.agencies (
  id uuid PRIMARY KEY, name text NOT NULL, owner_id uuid NOT NULL REFERENCES core.users,
  team_sharing boolean NOT NULL DEFAULT false             -- G-21: 4.4 rule 6
);
CREATE TABLE core.agent_profiles (
  user_id uuid PRIMARY KEY REFERENCES core.users,
  about varchar(300), photo_key text, agency_id uuid REFERENCES core.agencies,
  show_agency boolean NOT NULL DEFAULT true, years_letting smallint,
  inspection_gap_min smallint NOT NULL DEFAULT 30
);
CREATE TABLE core.agent_areas (
  agent_id uuid REFERENCES core.users, area_id uuid REFERENCES core.areas,
  PRIMARY KEY (agent_id, area_id)                         -- max 6 per agent (trigger)
);
CREATE TABLE core.inspection_hours (
  user_id uuid REFERENCES core.users, weekday smallint CHECK (weekday BETWEEN 0 AND 6),
  opens time, closes time, PRIMARY KEY (user_id, weekday)
);
CREATE TABLE core.agency_members (
  id uuid PRIMARY KEY,                                    -- G-21: an invitee may have no account yet
  agency_id uuid NOT NULL REFERENCES core.agencies, user_id uuid REFERENCES core.users,
  role text NOT NULL, status text NOT NULL,               -- owner|agent ; invited|active|removed
  invited_phone_enc bytea, invited_phone_hash bytea,      -- G-19
  UNIQUE (agency_id, user_id)
);

-- ───────────── core: listings ─────────────
CREATE TABLE core.listings (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES core.users,
  status text NOT NULL,                                   -- draft|in_review|changes_requested|rejected|live|paused|on_hold|unavailable|let|archived
  pause_reason text,                                      -- owner|plan_limit|report|stale
  showing_mode text,                                      -- agent|direct ; required at submit
  title text, bedrooms smallint, bathrooms smallint,      -- nullable in draft (FR-3.3); CHECK below
  floor_area_m2 integer, annual_rent bigint CHECK (annual_rent > 0),
  caution_deposit bigint NOT NULL DEFAULT 0 CHECK (caution_deposit >= 0), private_minimum bigint,
  open_to_offers boolean NOT NULL DEFAULT true, available_from date,
  address_line text, area_id uuid REFERENCES core.areas,
  pin geography(Point), public_pin geography(Point),      -- public_pin offset ~300 m, fixed once per listing
  description text, features text[] NOT NULL DEFAULT '{}',
  share_slug text UNIQUE,                                 -- G-21
  approved_at timestamptz,                                -- G-13
  published_at timestamptz, early_access_until timestamptz,
  availability_confirmed_at timestamptz, refreshed_at timestamptz,
  current_version integer NOT NULL DEFAULT 0, version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL, deleted_at timestamptz,
  CONSTRAINT complete_unless_draft CHECK (status IN ('draft','archived') OR (
    showing_mode IS NOT NULL AND title IS NOT NULL AND bedrooms IS NOT NULL AND bathrooms IS NOT NULL
    AND annual_rent IS NOT NULL AND address_line IS NOT NULL AND area_id IS NOT NULL
    AND pin IS NOT NULL AND public_pin IS NOT NULL))
);
CREATE TABLE core.listing_versions (
  listing_id uuid, version integer, snapshot jsonb NOT NULL,
  published_at timestamptz NOT NULL, PRIMARY KEY (listing_id, version)
);
CREATE TABLE core.listing_media (
  id uuid PRIMARY KEY, listing_id uuid NOT NULL REFERENCES core.listings,
  kind text NOT NULL, storage_key text NOT NULL, room_label text,
  position smallint NOT NULL, status text NOT NULL,       -- uploading|processing|ready|failed
  duration_s integer, width integer, height integer
);
CREATE TABLE core.listing_edit_log (
  id uuid PRIMARY KEY, listing_id uuid, actor_id uuid, field text,
  old_value jsonb, new_value jsonb, created_at timestamptz, undone_at timestamptz
);
CREATE TABLE core.listing_stats_daily (
  listing_id uuid, day date, views int, saves int, enquiries int, offers int, boosted boolean,
  PRIMARY KEY (listing_id, day)
);
CREATE TABLE core.listing_reports (
  id uuid PRIMARY KEY, listing_id uuid, reporter_id uuid, reason text, details text, status text, created_at timestamptz
);
CREATE TABLE core.saved_listings (
  user_id uuid, listing_id uuid, created_at timestamptz, rent_at_save bigint, PRIMARY KEY (user_id, listing_id)
);
CREATE TABLE core.saved_searches (
  id uuid PRIMARY KEY, user_id uuid, name text, criteria jsonb NOT NULL,
  alert_mode text NOT NULL, paused boolean DEFAULT false, last_opened_at timestamptz
);
CREATE TABLE core.recent_searches (                       -- G-21: FR-5.1
  id uuid PRIMARY KEY, user_id uuid NOT NULL, criteria jsonb NOT NULL, searched_at timestamptz NOT NULL
);

-- ───────────── core: mandates ─────────────
CREATE TABLE core.mandate_applications (
  id uuid PRIMARY KEY, listing_id uuid NOT NULL, agent_id uuid NOT NULL,
  pitch varchar(500) NOT NULL, status text NOT NULL, decline_reason text,
  offer_terms jsonb,                                      -- G-21: dates, rate, payer, scope as offered
  offer_expires_at timestamptz, created_at timestamptz, UNIQUE (listing_id, agent_id)
);
CREATE TABLE core.mandates (
  id uuid PRIMARY KEY, listing_id uuid NOT NULL, agent_id uuid NOT NULL, landlord_id uuid NOT NULL,
  type text NOT NULL DEFAULT 'non_exclusive', status text NOT NULL,   -- active|ended|expired
  starts_on date NOT NULL, ends_on date NOT NULL,
  commission_bps integer NOT NULL, commission_payer text NOT NULL,    -- renter|landlord
  edit_scope text[] NOT NULL,                             -- subset of photos, description, features
  ended_at timestamptz, end_reason text
);

-- ───────────── core: deals ─────────────
CREATE TABLE core.deals (
  id uuid PRIMARY KEY, reference text NOT NULL UNIQUE, listing_id uuid NOT NULL,
  renter_id uuid NOT NULL, landlord_id uuid NOT NULL, agent_id uuid, mandate_id uuid,
  status text NOT NULL, current_terms_version integer, agreed_terms_version integer,
  pay_by timestamptz, move_in_on date,
  renter_confirmed_at timestamptz, landlord_confirmed_at timestamptz,
  held_for_report_at timestamptz,                         -- E21: open pre-payment deals are held
  exception_from_status text,                             -- G-05: state to return to
  close_reason text, closed_at timestamptz, version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL
);
CREATE TABLE core.deal_participants (
  deal_id uuid, user_id uuid, role text, access_ended_at timestamptz,   -- G-21: 4.4 rule 5
  PRIMARY KEY (deal_id, user_id)
);
CREATE TABLE core.deal_messages (
  id uuid PRIMARY KEY, deal_id uuid NOT NULL, sender_id uuid,
  kind text NOT NULL,                                     -- text|system|bid|inspection|payment|case
  body text, payload jsonb, created_at timestamptz NOT NULL
);
CREATE TABLE core.bids (
  id uuid PRIMARY KEY, deal_id uuid NOT NULL, number smallint NOT NULL,
  side text NOT NULL, author_id uuid NOT NULL,            -- renter|landlord_side
  annual_rent bigint NOT NULL, move_in_on date NOT NULL, note text,
  status text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz,
  UNIQUE (deal_id, number)
);
CREATE TABLE core.terms_versions (
  deal_id uuid, version integer, status text NOT NULL,    -- pending_landlord|approved|agreed|superseded|declined
  proposed_by text NOT NULL DEFAULT 'system',             -- G-11: system|landlord|renter
  lines jsonb NOT NULL,                                   -- [{code,label,amount,basis,payer,recipient,refundable}]
  renter_total bigint NOT NULL, landlord_net bigint NOT NULL,
  config_snapshot jsonb NOT NULL, tenancy_start date, tenancy_end date,
  agreement_doc_key text, landlord_approved_at timestamptz, renter_agreed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (deal_id, version)
);
CREATE TABLE core.inspections (
  id uuid PRIMARY KEY, deal_id uuid NOT NULL, approver_id uuid NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  status text NOT NULL, reply_by timestamptz, suggested_slots jsonb,
  decline_reason text, no_show_by text, created_at timestamptz
);
CREATE TABLE core.deal_cancellations (                    -- G-21: gives cancellation_id its row
  id uuid PRIMARY KEY, deal_id uuid NOT NULL REFERENCES core.deals, requested_by uuid NOT NULL,
  requested_role text NOT NULL, reason text, status text NOT NULL,      -- pending|agreed|declined|case_opened|not_upheld
  case_id uuid, created_at timestamptz NOT NULL, resolved_at timestamptz
);

-- ───────────── money ─────────────
CREATE TABLE money.payments (
  id uuid PRIMARY KEY, purpose text NOT NULL,             -- deal|pass|boost_pack|seat|unmatched (money that fits no open payment: E1-E3)
  deal_id uuid, terms_version integer, purchase_id uuid, payer_id uuid NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0), method text NOT NULL,      -- bank_transfer|card
  status text NOT NULL, partner text NOT NULL, partner_ref text UNIQUE,
  virtual_account jsonb, checkout_url text, expires_at timestamptz, failure_reason text,
  payer_name_match boolean,
  idempotency_key text NOT NULL UNIQUE, created_at timestamptz
);
CREATE TABLE money.partner_events (                       -- append-only; only signature-verified events (G-17)
  id uuid PRIMARY KEY, partner text NOT NULL, event_id text NOT NULL, type text NOT NULL,
  payload jsonb NOT NULL, signature_ok boolean NOT NULL CHECK (signature_ok), received_at timestamptz,
  UNIQUE (partner, event_id)
);
CREATE TABLE money.partner_event_processing (             -- G-17: mutable status lives beside the immutable event
  event_id uuid PRIMARY KEY REFERENCES money.partner_events,
  processed_at timestamptz, outcome text, attempts smallint NOT NULL DEFAULT 0, last_error text
);
CREATE TABLE money.rejected_webhooks (                    -- G-17: forged or stale calls never take an event_id slot
  id uuid PRIMARY KEY, partner text NOT NULL, reason text NOT NULL,
  raw_body bytea NOT NULL, headers jsonb NOT NULL, received_at timestamptz NOT NULL
);
CREATE TABLE money.ledger_entries (                       -- append-only
  id uuid PRIMARY KEY, journal_id uuid NOT NULL, account text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('debit','credit')),
  amount bigint NOT NULL CHECK (amount > 0), deal_id uuid, payment_id uuid,
  memo text, created_at timestamptz NOT NULL
);
CREATE TABLE money.journals (                             -- G-21: makes each posting idempotent
  id uuid PRIMARY KEY, kind text NOT NULL, idempotency_key text NOT NULL UNIQUE, created_at timestamptz NOT NULL
);
ALTER TABLE money.ledger_entries ADD FOREIGN KEY (journal_id) REFERENCES money.journals;
CREATE TABLE money.payout_accounts (
  id uuid PRIMARY KEY, user_id uuid NOT NULL, bank_code text NOT NULL,
  account_last4 text NOT NULL, account_token text NOT NULL,             -- partner token; full number never stored
  account_name text NOT NULL, name_match boolean NOT NULL,
  status text NOT NULL,                                   -- security_wait|active|stopped|replaced|name_mismatch
  active_from timestamptz, stopped_at timestamptz
);
CREATE TABLE money.releases (
  id uuid PRIMARY KEY, deal_id uuid UNIQUE, approved_at timestamptz,
  approved_by text, case_id uuid                          -- approved_by: 'joint_confirmation' | 'case_decision'
);
CREATE TABLE money.transfers (                            -- G-16
  id uuid PRIMARY KEY, release_id uuid NOT NULL REFERENCES money.releases,
  recipient_role text NOT NULL CHECK (recipient_role IN ('landlord','agent','kribb')),
  recipient_id uuid, amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL,                                   -- pending|instructed|created|failed
  idempotency_key text NOT NULL UNIQUE, partner_ref text UNIQUE, failure_reason text,
  created_at timestamptz NOT NULL, UNIQUE (release_id, recipient_role)
);
CREATE TABLE money.payouts (
  id uuid PRIMARY KEY, reference text UNIQUE, release_id uuid, deal_id uuid,
  transfer_id uuid REFERENCES money.transfers,            -- G-16
  recipient_id uuid, recipient_role text, payout_account_id uuid,
  amount bigint NOT NULL, status text NOT NULL, partner_ref text, failure_reason text,
  expected_by date, paid_at timestamptz
);
CREATE TABLE money.refunds (                              -- money fields immutable; status moves forward only (G-18)
  id uuid PRIMARY KEY, payment_id uuid NOT NULL, case_id uuid, cancellation_id uuid,
  reason text NOT NULL,                                   -- case_decision|cancellation|duplicate|late|wrong_amount
  amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL, destination_last4 text, expected_by date, partner_ref text,
  idempotency_key text NOT NULL UNIQUE, created_at timestamptz
);
CREATE TABLE money.commission_recoveries (
  id uuid PRIMARY KEY, payout_id uuid, case_id uuid, amount bigint, status text, review_until date
);
CREATE TABLE money.receipts (                             -- G-21: GET /v1/receipts/{id}
  id uuid PRIMARY KEY, reference text NOT NULL UNIQUE, owner_id uuid NOT NULL,
  kind text NOT NULL, source_id uuid NOT NULL,            -- payment|refund|pass|payout
  lines jsonb NOT NULL, total bigint NOT NULL, pdf_key text, issued_at timestamptz NOT NULL,
  UNIQUE (kind, source_id)
);
CREATE TABLE money.pass_purchases (
  id uuid PRIMARY KEY, reference text UNIQUE, user_id uuid, agency_id uuid,
  product text NOT NULL,                                  -- renter_priority|landlord_plus|landlord_pro|agent_plus|agent_pro|agent_premium|boost_pack_N|seat
  length_days smallint, price bigint NOT NULL, vat bigint NOT NULL,
  payment_id uuid, status text NOT NULL, created_at timestamptz
);
CREATE TABLE money.entitlements (
  id uuid PRIMARY KEY, user_id uuid, agency_id uuid,
  plan text NOT NULL, plan_family text NOT NULL,          -- renter|landlord|agent|seat
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, limits jsonb NOT NULL,
  purchase_id uuid, status text NOT NULL,
  CHECK (ends_at > starts_at),
  EXCLUDE USING gist (coalesce(agency_id, user_id) WITH =, plan_family WITH =, tstzrange(starts_at, ends_at) WITH &&)
    WHERE (status = 'active' AND plan_family <> 'seat')
);
CREATE TABLE money.boost_credit_entries (
  id uuid PRIMARY KEY, owner_id uuid, source text,        -- plan|pack|spend|expiry
  delta integer NOT NULL, expires_at timestamptz, boost_id uuid, created_at timestamptz
);
CREATE TABLE money.boosts (
  id uuid PRIMARY KEY, listing_id uuid, owner_id uuid, days smallint, credits smallint,
  starts_at timestamptz, ends_at timestamptz, status text  -- scheduled|active|paused|ended|cancelled (paused: G-26)
);
CREATE TABLE money.refresh_slots (
  owner_id uuid, listing_id uuid, run_time time DEFAULT '08:00', PRIMARY KEY (owner_id, listing_id)
);

-- ───────────── core: CRM and reviews ─────────────
CREATE TABLE core.leads (
  id uuid PRIMARY KEY, agent_id uuid, renter_id uuid, criteria jsonb,
  match_level text, status text, deal_id uuid, created_at timestamptz, UNIQUE (agent_id, renter_id)
);
CREATE TABLE core.contacts (
  id uuid PRIMARY KEY, owner_id uuid, person_id uuid, role text, UNIQUE (owner_id, person_id)
);
CREATE TABLE core.contact_notes (id uuid PRIMARY KEY, contact_id uuid, body text, created_at timestamptz);
CREATE TABLE core.reminders (
  id uuid PRIMARY KEY, owner_id uuid, contact_id uuid, note text, due_at timestamptz, done_at timestamptz
);
CREATE TABLE core.agent_metrics (                         -- G-21: LND-14/LND-15 read model
  agent_id uuid PRIMARY KEY REFERENCES core.users, lettings_12m int NOT NULL DEFAULT 0,
  avg_days_to_let numeric(6,1), median_reply_minutes int, updated_at timestamptz NOT NULL
);
CREATE TABLE core.reviews (
  id uuid PRIMARY KEY, deal_id uuid NOT NULL, author_id uuid NOT NULL, subject_id uuid NOT NULL,
  author_role text NOT NULL, rating smallint CHECK (rating BETWEEN 1 AND 5),
  tags text[], body varchar(600), reply varchar(600), replied_at timestamptz,
  hidden_at timestamptz, created_at timestamptz, UNIQUE (deal_id, author_id, subject_id)
);

-- ───────────── ops ─────────────
CREATE TABLE ops.cases (
  id uuid PRIMARY KEY, reference text UNIQUE,
  deal_id uuid, subject_user_id uuid,                     -- G-20: security cases may have no deal
  kind text NOT NULL,                                     -- listing_mismatch|landlord_backed_out|move_in_unconfirmed|cancellation|payment|security|other
  raised_by uuid, status text NOT NULL,                   -- awaiting_reply|evidence_requested|ready_to_decide|decided|review_requested|review_decided|closed
  reply_due timestamptz, decide_by timestamptz,
  clock_paused_at timestamptz, assignee_id uuid, held_amount bigint, created_at timestamptz,
  CHECK (deal_id IS NOT NULL OR (kind = 'security' AND subject_user_id IS NOT NULL))
);
CREATE TABLE ops.case_evidence (
  id uuid PRIMARY KEY, case_id uuid, author_id uuid, kind text, note text, file_keys text[], created_at timestamptz
);
CREATE TABLE ops.case_messages (                          -- G-21: POST /v1/cases/{id}/messages
  id uuid PRIMARY KEY, case_id uuid NOT NULL, sender_type text NOT NULL, sender_id uuid NOT NULL,
  body text NOT NULL, created_at timestamptz NOT NULL
);
CREATE TABLE ops.case_decisions (
  id uuid PRIMARY KEY, case_id uuid, kind text,           -- decision|review
  outcome text, refund_amount bigint, reason text NOT NULL, decided_by uuid NOT NULL,
  approval_status text NOT NULL,                          -- G-21: not_required|pending|approved|rejected
  approved_by uuid, created_at timestamptz, CHECK (approved_by IS NULL OR approved_by <> decided_by)
);
CREATE TABLE ops.evidence_requests (
  id uuid PRIMARY KEY, case_id uuid, target_user uuid, what text, due_at timestamptz, answered_at timestamptz
);
CREATE TABLE ops.audit_log (                              -- append-only
  id bigserial PRIMARY KEY, actor_type text, actor_id uuid, action text, entity text, entity_id uuid,
  before jsonb, after jsonb, reason text, evidence jsonb, ip inet, at timestamptz
);
CREATE TABLE ops.config_values (
  key text, value jsonb, effective_from timestamptz, set_by uuid, approved_by uuid,
  PRIMARY KEY (key, effective_from)
);
CREATE TABLE ops.approval_requests (                      -- G-21: maker-checker for config, manual money, staff TOTP reset
  id uuid PRIMARY KEY, kind text NOT NULL, payload jsonb NOT NULL, reason text NOT NULL,
  maker_id uuid NOT NULL, checker_id uuid, status text NOT NULL,        -- pending|approved|rejected|expired
  created_at timestamptz NOT NULL, decided_at timestamptz, CHECK (checker_id IS NULL OR checker_id <> maker_id)
);
CREATE TABLE ops.notifications (
  id uuid PRIMARY KEY, user_id uuid, role text, category text, event text, title text, body text,
  data jsonb, channels text[], read_at timestamptz, created_at timestamptz
);
CREATE TABLE ops.notification_deliveries (                -- G-21: one row per channel, retry-safe
  id uuid PRIMARY KEY, notification_id uuid NOT NULL REFERENCES ops.notifications, channel text NOT NULL,
  status text NOT NULL, provider_ref text, attempts smallint NOT NULL DEFAULT 0, send_after timestamptz,
  sent_at timestamptz, UNIQUE (notification_id, channel)
);
CREATE TABLE ops.notification_prefs (
  user_id uuid, role text, category text, push boolean, sms boolean, PRIMARY KEY (user_id, role, category)
);
CREATE TABLE ops.support_requests (
  id uuid PRIMARY KEY, user_id uuid, topic text, body text, attachments text[], channel text, status text, created_at timestamptz
);
CREATE TABLE ops.support_messages (                       -- G-21: FR-21.1 chat and staff replies
  id uuid PRIMARY KEY, request_id uuid NOT NULL REFERENCES ops.support_requests, sender_type text NOT NULL,
  sender_id uuid NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL
);
CREATE TABLE ops.payment_reports (
  id uuid PRIMARY KEY, payment_id uuid, deal_id uuid, user_id uuid, reason text, details text,
  screenshot_key text, status text, created_at timestamptz
);
CREATE TABLE ops.staff_users (
  id uuid PRIMARY KEY, email citext UNIQUE, password_hash text,         -- G-21: Argon2id
  roles text[], totp_secret_enc bytea, status text
);
CREATE TABLE ops.staff_sessions (                         -- G-21: core.sessions references app users only
  id uuid PRIMARY KEY, staff_id uuid NOT NULL REFERENCES ops.staff_users, refresh_token_hash text NOT NULL,
  expires_at timestamptz NOT NULL, last_seen_at timestamptz, revoked_at timestamptz
);
CREATE TABLE ops.data_requests (
  id uuid PRIMARY KEY, user_id uuid, kind text,           -- export|deletion|correction
  status text, due_at timestamptz, completed_at timestamptz
);
CREATE TABLE ops.calls (
  id uuid PRIMARY KEY, deal_id uuid, caller_id uuid, callee_id uuid, provider_ref text,
  recording_key text, duration_s int, started_at timestamptz
);
CREATE TABLE ops.domain_events (                          -- G-21: transactional outbox and SSE replay source
  id bigserial PRIMARY KEY, type text NOT NULL, aggregate text NOT NULL, aggregate_id uuid NOT NULL,
  deal_id uuid, audience uuid[] NOT NULL DEFAULT '{}', payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL, dispatched_at timestamptz
);
CREATE TABLE ops.idempotency_keys (                       -- G-21
  key uuid NOT NULL, actor_id uuid NOT NULL, route text NOT NULL, body_hash bytea NOT NULL,
  status_code smallint, response jsonb, created_at timestamptz NOT NULL, PRIMARY KEY (actor_id, key)
);
CREATE TABLE ops.holidays (day date PRIMARY KEY, name text NOT NULL);   -- G-21: 5.4
CREATE TABLE ops.system_windows (                         -- G-21: 13.5; drives deadline extension (E23)
  id uuid PRIMARY KEY, status text NOT NULL,              -- degraded|payments_paused|maintenance|read_only
  starts_at timestamptz NOT NULL, planned_until timestamptz, ended_at timestamptz, reason text NOT NULL, set_by uuid
);
CREATE TABLE ops.reconciliation_runs (                    -- G-21
  id uuid PRIMARY KEY, for_date date NOT NULL UNIQUE, status text NOT NULL, totals jsonb NOT NULL, finished_at timestamptz
);
CREATE TABLE ops.reconciliation_items (
  id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES ops.reconciliation_runs, deal_id uuid, kind text NOT NULL,
  expected bigint, actual bigint, status text NOT NULL, resolved_by uuid, resolution text
);

-- Human references
CREATE SEQUENCE core.deal_ref_seq; CREATE SEQUENCE ops.case_ref_seq;
CREATE SEQUENCE money.sub_ref_seq; CREATE SEQUENCE money.pay_ref_seq;

-- ───────────── indexes (7.6) ─────────────
CREATE UNIQUE INDEX one_active_mandate ON core.mandates (listing_id) WHERE status = 'active';
CREATE UNIQUE INDEX one_open_deal ON core.deals (listing_id, renter_id)
  WHERE status NOT IN ('CLOSED_PASSED','CLOSED_BEFORE_PAYMENT','PAYMENT_EXPIRED','SETTLED','REFUNDED','PARTIALLY_REFUNDED');
CREATE UNIQUE INDEX one_held_deal ON core.deals (listing_id)
  WHERE status IN ('AWAITING_PAYMENT','PAYMENT_PROCESSING','FUNDED','CANCELLATION_REQUESTED','DISPUTED',
    'AWAITING_MOVE_IN_CONFIRMATION','RELEASE_APPROVED','SETTLEMENT_PROCESSING','PAYOUT_FAILED',
    'SETTLEMENT_EXCEPTION');                              -- G-05: added
CREATE UNIQUE INDEX one_confirmed_deal_payment ON money.payments (deal_id)     -- 7.4: only one confirmed deal payment
  WHERE purpose = 'deal' AND status = 'confirmed';
CREATE UNIQUE INDEX one_active_payout_account ON money.payout_accounts (user_id) WHERE status = 'active';
CREATE UNIQUE INDEX one_open_case ON ops.cases (deal_id) WHERE status <> 'closed';
CREATE UNIQUE INDEX one_active_bid ON core.bids (deal_id) WHERE status = 'active';   -- added: supports FR-9.4
CREATE INDEX listings_geo ON core.listings USING gist (public_pin) WHERE status = 'live';
CREATE INDEX listings_feed ON core.listings (area_id, status, refreshed_at DESC);
CREATE INDEX listings_text ON core.listings USING gin (to_tsvector('english', title || ' ' || coalesce(description,'')));
CREATE INDEX deals_by_user ON core.deal_participants (user_id);
CREATE INDEX msgs_by_deal ON core.deal_messages (deal_id, created_at);
CREATE INDEX cases_queue ON ops.cases (status, decide_by);
CREATE INDEX ledger_by_deal ON money.ledger_entries (deal_id);
CREATE INDEX ledger_by_account ON money.ledger_entries (account);
CREATE INDEX events_undispatched ON ops.domain_events (id) WHERE dispatched_at IS NULL;

-- ───────────── triggers ─────────────
CREATE FUNCTION ops.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% on %.% is not allowed: append-only', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME; END $$;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON money.ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION ops.reject_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON money.journals       FOR EACH STATEMENT EXECUTE FUNCTION ops.reject_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON money.partner_events FOR EACH STATEMENT EXECUTE FUNCTION ops.reject_mutation();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON ops.audit_log        FOR EACH STATEMENT EXECUTE FUNCTION ops.reject_mutation();

CREATE FUNCTION money.check_journal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad bigint; held bigint;
BEGIN
  SELECT coalesce(sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END),0) INTO bad
    FROM money.ledger_entries WHERE journal_id = NEW.journal_id;
  IF bad <> 0 THEN RAISE EXCEPTION 'journal % does not balance (off by % kobo)', NEW.journal_id, bad; END IF;
  IF NEW.account LIKE 'held:deal:%' THEN
    SELECT coalesce(sum(CASE direction WHEN 'credit' THEN amount ELSE -amount END),0) INTO held
      FROM money.ledger_entries WHERE account = NEW.account;
    IF held < 0 THEN RAISE EXCEPTION 'account % would go below zero (% kobo)', NEW.account, held; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_balances AFTER INSERT ON money.ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION money.check_journal();

CREATE FUNCTION money.guard_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE paid bigint; refunded bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'refunds are never deleted'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.payment_id, NEW.case_id, NEW.cancellation_id, NEW.amount, NEW.reason, NEW.idempotency_key)
       IS DISTINCT FROM (OLD.id, OLD.payment_id, OLD.case_id, OLD.cancellation_id, OLD.amount, OLD.reason, OLD.idempotency_key)
    THEN RAISE EXCEPTION 'refund money fields are immutable'; END IF;
    RETURN NEW;
  END IF;
  SELECT amount INTO paid FROM money.payments WHERE id = NEW.payment_id FOR UPDATE;
  SELECT coalesce(sum(amount),0) INTO refunded FROM money.refunds WHERE payment_id = NEW.payment_id AND status <> 'failed';
  IF paid IS NULL OR refunded + NEW.amount > paid THEN RAISE EXCEPTION 'refunds would exceed payment %', NEW.payment_id; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_refund BEFORE INSERT OR UPDATE OR DELETE ON money.refunds FOR EACH ROW EXECUTE FUNCTION money.guard_refund();

CREATE FUNCTION core.max_agent_areas() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM core.users WHERE id = NEW.agent_id FOR UPDATE;
  IF (SELECT count(*) FROM core.agent_areas WHERE agent_id = NEW.agent_id) >= 6 THEN RAISE EXCEPTION 'max 6 areas per agent'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER max_agent_areas BEFORE INSERT ON core.agent_areas FOR EACH ROW EXECUTE FUNCTION core.max_agent_areas();

-- ═════════════ Added by prompt 00 (not in the given SQL) ═════════════
-- ───────────── remaining foreign keys ─────────────
-- Columns left without one on purpose, because they can point at more than one table:
--   verification_checks.subject_id, audit_log.actor_id/entity_id, domain_events.aggregate_id, receipts.source_id,
--   idempotency_keys.actor_id, case_messages.sender_id, support_messages.sender_id, case_evidence.author_id,
--   cases.raised_by, boosts.owner_id, boost_credit_entries.owner_id, refresh_slots.owner_id (user or agency),
--   and config_values.set_by/approved_by (the seed is approved by the bootstrap, not by a staff member).
ALTER TABLE core.bids ADD FOREIGN KEY (author_id) REFERENCES core.users;
ALTER TABLE core.bids ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE core.contact_notes ADD FOREIGN KEY (contact_id) REFERENCES core.contacts;
ALTER TABLE core.contacts ADD FOREIGN KEY (owner_id) REFERENCES core.users;
ALTER TABLE core.contacts ADD FOREIGN KEY (person_id) REFERENCES core.users;
ALTER TABLE core.deal_cancellations ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE core.deal_cancellations ADD FOREIGN KEY (requested_by) REFERENCES core.users;
ALTER TABLE core.deal_messages ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE core.deal_messages ADD FOREIGN KEY (sender_id) REFERENCES core.users;
ALTER TABLE core.deal_participants ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE core.deal_participants ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE core.deals ADD FOREIGN KEY (agent_id) REFERENCES core.users;
ALTER TABLE core.deals ADD FOREIGN KEY (landlord_id) REFERENCES core.users;
ALTER TABLE core.deals ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.deals ADD FOREIGN KEY (mandate_id) REFERENCES core.mandates;
ALTER TABLE core.deals ADD FOREIGN KEY (renter_id) REFERENCES core.users;
ALTER TABLE core.inspections ADD FOREIGN KEY (approver_id) REFERENCES core.users;
ALTER TABLE core.inspections ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE core.leads ADD FOREIGN KEY (agent_id) REFERENCES core.users;
ALTER TABLE core.leads ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE core.leads ADD FOREIGN KEY (renter_id) REFERENCES core.users;
ALTER TABLE core.listing_edit_log ADD FOREIGN KEY (actor_id) REFERENCES core.users;
ALTER TABLE core.listing_edit_log ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.listing_reports ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.listing_reports ADD FOREIGN KEY (reporter_id) REFERENCES core.users;
ALTER TABLE core.listing_stats_daily ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.listing_versions ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.mandate_applications ADD FOREIGN KEY (agent_id) REFERENCES core.users;
ALTER TABLE core.mandate_applications ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.mandates ADD FOREIGN KEY (agent_id) REFERENCES core.users;
ALTER TABLE core.mandates ADD FOREIGN KEY (landlord_id) REFERENCES core.users;
ALTER TABLE core.mandates ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.recent_searches ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE core.reminders ADD FOREIGN KEY (contact_id) REFERENCES core.contacts;
ALTER TABLE core.reminders ADD FOREIGN KEY (owner_id) REFERENCES core.users;
ALTER TABLE core.reviews ADD FOREIGN KEY (author_id) REFERENCES core.users;
ALTER TABLE core.reviews ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE core.reviews ADD FOREIGN KEY (subject_id) REFERENCES core.users;
ALTER TABLE core.saved_listings ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE core.saved_listings ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE core.saved_searches ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE core.terms_versions ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE core.verification_checks ADD FOREIGN KEY (reviewed_by) REFERENCES ops.staff_users;
ALTER TABLE money.boost_credit_entries ADD FOREIGN KEY (boost_id) REFERENCES money.boosts;
ALTER TABLE money.boosts ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE money.commission_recoveries ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE money.commission_recoveries ADD FOREIGN KEY (payout_id) REFERENCES money.payouts;
ALTER TABLE money.entitlements ADD FOREIGN KEY (agency_id) REFERENCES core.agencies;
ALTER TABLE money.entitlements ADD FOREIGN KEY (purchase_id) REFERENCES money.pass_purchases;
ALTER TABLE money.entitlements ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE money.ledger_entries ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE money.ledger_entries ADD FOREIGN KEY (payment_id) REFERENCES money.payments;
ALTER TABLE money.pass_purchases ADD FOREIGN KEY (agency_id) REFERENCES core.agencies;
ALTER TABLE money.pass_purchases ADD FOREIGN KEY (payment_id) REFERENCES money.payments;
ALTER TABLE money.pass_purchases ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE money.payments ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE money.payments ADD FOREIGN KEY (payer_id) REFERENCES core.users;
ALTER TABLE money.payments ADD FOREIGN KEY (purchase_id) REFERENCES money.pass_purchases;
ALTER TABLE money.payout_accounts ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE money.payouts ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE money.payouts ADD FOREIGN KEY (payout_account_id) REFERENCES money.payout_accounts;
ALTER TABLE money.payouts ADD FOREIGN KEY (recipient_id) REFERENCES core.users;
ALTER TABLE money.payouts ADD FOREIGN KEY (release_id) REFERENCES money.releases;
ALTER TABLE money.receipts ADD FOREIGN KEY (owner_id) REFERENCES core.users;
ALTER TABLE money.refresh_slots ADD FOREIGN KEY (listing_id) REFERENCES core.listings;
ALTER TABLE money.refunds ADD FOREIGN KEY (cancellation_id) REFERENCES core.deal_cancellations;
ALTER TABLE money.refunds ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE money.refunds ADD FOREIGN KEY (payment_id) REFERENCES money.payments;
ALTER TABLE money.releases ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE money.releases ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE money.transfers ADD FOREIGN KEY (recipient_id) REFERENCES core.users;
ALTER TABLE ops.approval_requests ADD FOREIGN KEY (checker_id) REFERENCES ops.staff_users;
ALTER TABLE ops.approval_requests ADD FOREIGN KEY (maker_id) REFERENCES ops.staff_users;
ALTER TABLE ops.calls ADD FOREIGN KEY (callee_id) REFERENCES core.users;
ALTER TABLE ops.calls ADD FOREIGN KEY (caller_id) REFERENCES core.users;
ALTER TABLE ops.calls ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE ops.case_decisions ADD FOREIGN KEY (approved_by) REFERENCES ops.staff_users;
ALTER TABLE ops.case_decisions ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE ops.case_decisions ADD FOREIGN KEY (decided_by) REFERENCES ops.staff_users;
ALTER TABLE ops.case_evidence ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE ops.case_messages ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE ops.cases ADD FOREIGN KEY (assignee_id) REFERENCES ops.staff_users;
ALTER TABLE ops.cases ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE ops.cases ADD FOREIGN KEY (subject_user_id) REFERENCES core.users;
ALTER TABLE ops.data_requests ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE ops.domain_events ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE ops.evidence_requests ADD FOREIGN KEY (case_id) REFERENCES ops.cases;
ALTER TABLE ops.evidence_requests ADD FOREIGN KEY (target_user) REFERENCES core.users;
ALTER TABLE ops.notification_prefs ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE ops.notifications ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE ops.payment_reports ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE ops.payment_reports ADD FOREIGN KEY (payment_id) REFERENCES money.payments;
ALTER TABLE ops.payment_reports ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE ops.reconciliation_items ADD FOREIGN KEY (deal_id) REFERENCES core.deals;
ALTER TABLE ops.reconciliation_items ADD FOREIGN KEY (resolved_by) REFERENCES ops.staff_users;
ALTER TABLE ops.support_requests ADD FOREIGN KEY (user_id) REFERENCES core.users;
ALTER TABLE ops.system_windows ADD FOREIGN KEY (set_by) REFERENCES ops.staff_users;

-- ───────────── status lists from the comments above and 6.4 ─────────────
ALTER TABLE core.users ADD CONSTRAINT users_status_valid CHECK (status IN ('active', 'suspended', 'locked', 'pending_deletion', 'deleted'));
ALTER TABLE core.otp_challenges ADD CONSTRAINT otp_challenges_purpose_valid CHECK (purpose IN ('sign_in', 'number_change', 'step_up'));
ALTER TABLE core.otp_challenges ADD CONSTRAINT otp_challenges_channel_valid CHECK (channel IN ('sms', 'voice'));
ALTER TABLE core.number_changes ADD CONSTRAINT number_changes_status_valid CHECK (status IN ('code_pending', 'selfie_pending', 'completed', 'failed', 'manual_review'));
ALTER TABLE core.verification_checks ADD CONSTRAINT verification_checks_subject_type_valid CHECK (subject_type IN ('user', 'listing'));
ALTER TABLE core.verification_checks ADD CONSTRAINT verification_checks_kind_valid CHECK (kind IN ('phone', 'identity', 'lasrera', 'ownership', 'utility_bill', 'landlord_id', 'payout_name'));
ALTER TABLE core.verification_checks ADD CONSTRAINT verification_checks_status_valid CHECK (status IN ('pending', 'approved', 'failed', 'expired'));
ALTER TABLE core.agency_members ADD CONSTRAINT agency_members_role_valid CHECK (role IN ('owner', 'agent'));
ALTER TABLE core.agency_members ADD CONSTRAINT agency_members_status_valid CHECK (status IN ('invited', 'active', 'removed'));
ALTER TABLE core.listings ADD CONSTRAINT listings_status_valid CHECK (status IN ('draft', 'in_review', 'changes_requested', 'rejected', 'live', 'paused', 'on_hold', 'unavailable', 'let', 'archived'));
ALTER TABLE core.listings ADD CONSTRAINT listings_pause_reason_valid CHECK (pause_reason IN ('owner', 'plan_limit', 'report', 'stale'));
ALTER TABLE core.listings ADD CONSTRAINT listings_showing_mode_valid CHECK (showing_mode IN ('agent', 'direct'));
ALTER TABLE core.listing_media ADD CONSTRAINT listing_media_status_valid CHECK (status IN ('uploading', 'processing', 'ready', 'failed'));
ALTER TABLE core.mandates ADD CONSTRAINT mandates_status_valid CHECK (status IN ('active', 'ended', 'expired'));
ALTER TABLE core.mandates ADD CONSTRAINT mandates_commission_payer_valid CHECK (commission_payer IN ('renter', 'landlord'));
ALTER TABLE core.deals ADD CONSTRAINT deals_status_valid CHECK (status IN ('INQUIRY', 'NEGOTIATING', 'TERMS_PENDING_LANDLORD', 'AWAITING_PAYMENT', 'PAYMENT_PROCESSING', 'PAYMENT_EXPIRED', 'FUNDED', 'CANCELLATION_REQUESTED', 'DISPUTED', 'AWAITING_MOVE_IN_CONFIRMATION', 'RELEASE_APPROVED', 'SETTLEMENT_PROCESSING', 'PAYOUT_FAILED', 'SETTLEMENT_EXCEPTION', 'SETTLED', 'REFUND_PENDING', 'REFUNDED', 'PARTIALLY_REFUNDED', 'CLOSED_PASSED', 'CLOSED_BEFORE_PAYMENT'));
ALTER TABLE core.deals ADD CONSTRAINT deals_exception_from_status_valid CHECK (exception_from_status IN ('INQUIRY', 'NEGOTIATING', 'TERMS_PENDING_LANDLORD', 'AWAITING_PAYMENT', 'PAYMENT_PROCESSING', 'PAYMENT_EXPIRED', 'FUNDED', 'CANCELLATION_REQUESTED', 'DISPUTED', 'AWAITING_MOVE_IN_CONFIRMATION', 'RELEASE_APPROVED', 'SETTLEMENT_PROCESSING', 'PAYOUT_FAILED', 'SETTLEMENT_EXCEPTION', 'SETTLED', 'REFUND_PENDING', 'REFUNDED', 'PARTIALLY_REFUNDED', 'CLOSED_PASSED', 'CLOSED_BEFORE_PAYMENT'));
ALTER TABLE core.deal_messages ADD CONSTRAINT deal_messages_kind_valid CHECK (kind IN ('text', 'system', 'bid', 'inspection', 'payment', 'case'));
ALTER TABLE core.bids ADD CONSTRAINT bids_side_valid CHECK (side IN ('renter', 'landlord_side'));
ALTER TABLE core.terms_versions ADD CONSTRAINT terms_versions_status_valid CHECK (status IN ('pending_landlord', 'approved', 'agreed', 'superseded', 'declined'));
ALTER TABLE core.terms_versions ADD CONSTRAINT terms_versions_proposed_by_valid CHECK (proposed_by IN ('system', 'landlord', 'renter'));
ALTER TABLE core.deal_cancellations ADD CONSTRAINT deal_cancellations_status_valid CHECK (status IN ('pending', 'agreed', 'declined', 'case_opened', 'not_upheld'));
ALTER TABLE money.payments ADD CONSTRAINT payments_purpose_valid CHECK (purpose IN ('deal', 'pass', 'boost_pack', 'seat', 'unmatched'));
ALTER TABLE money.payments ADD CONSTRAINT payments_method_valid CHECK (method IN ('bank_transfer', 'card'));
ALTER TABLE money.payout_accounts ADD CONSTRAINT payout_accounts_status_valid CHECK (status IN ('security_wait', 'active', 'stopped', 'replaced', 'name_mismatch'));
ALTER TABLE money.releases ADD CONSTRAINT releases_approved_by_valid CHECK (approved_by IN ('joint_confirmation', 'case_decision'));
ALTER TABLE money.transfers ADD CONSTRAINT transfers_status_valid CHECK (status IN ('pending', 'instructed', 'created', 'failed'));
ALTER TABLE money.refunds ADD CONSTRAINT refunds_reason_valid CHECK (reason IN ('case_decision', 'cancellation', 'duplicate', 'late', 'wrong_amount'));
ALTER TABLE money.receipts ADD CONSTRAINT receipts_kind_valid CHECK (kind IN ('payment', 'refund', 'pass', 'payout'));
ALTER TABLE money.entitlements ADD CONSTRAINT entitlements_plan_family_valid CHECK (plan_family IN ('renter', 'landlord', 'agent', 'seat'));
ALTER TABLE money.boost_credit_entries ADD CONSTRAINT boost_credit_entries_source_valid CHECK (source IN ('plan', 'pack', 'spend', 'expiry'));
ALTER TABLE money.boosts ADD CONSTRAINT boosts_status_valid CHECK (status IN ('scheduled', 'active', 'paused', 'ended', 'cancelled'));
ALTER TABLE ops.cases ADD CONSTRAINT cases_kind_valid CHECK (kind IN ('listing_mismatch', 'landlord_backed_out', 'move_in_unconfirmed', 'cancellation', 'payment', 'security', 'other'));
ALTER TABLE ops.cases ADD CONSTRAINT cases_status_valid CHECK (status IN ('awaiting_reply', 'evidence_requested', 'ready_to_decide', 'decided', 'review_requested', 'review_decided', 'closed'));
ALTER TABLE ops.case_decisions ADD CONSTRAINT case_decisions_kind_valid CHECK (kind IN ('decision', 'review'));
ALTER TABLE ops.case_decisions ADD CONSTRAINT case_decisions_approval_status_valid CHECK (approval_status IN ('not_required', 'pending', 'approved', 'rejected'));
ALTER TABLE ops.approval_requests ADD CONSTRAINT approval_requests_status_valid CHECK (status IN ('pending', 'approved', 'rejected', 'expired'));
ALTER TABLE ops.data_requests ADD CONSTRAINT data_requests_kind_valid CHECK (kind IN ('export', 'deletion', 'correction'));
ALTER TABLE ops.system_windows ADD CONSTRAINT system_windows_status_valid CHECK (status IN ('degraded', 'payments_paused', 'maintenance', 'read_only'));
ALTER TABLE core.users ADD CONSTRAINT users_roles_valid CHECK (roles <@ ARRAY['renter','landlord','agent'] AND cardinality(roles) > 0);
ALTER TABLE core.sessions ADD CONSTRAINT sessions_active_role_valid CHECK (active_role IN ('renter','landlord','agent'));
ALTER TABLE core.mandates ADD CONSTRAINT mandates_edit_scope_valid CHECK (edit_scope <@ ARRAY['photos','description','features']);
ALTER TABLE money.pass_purchases ADD CONSTRAINT pass_purchases_product_valid
  CHECK (product IN ('renter_priority','landlord_plus','landlord_pro','agent_plus','agent_pro','agent_premium','seat') OR product ~ '^boost_pack_[0-9]+$');
ALTER TABLE ops.staff_users ADD CONSTRAINT staff_users_roles_valid
  CHECK (roles <@ ARRAY['case_reviewer','case_lead','listing_reviewer','finance_ops','support','admin']);
-- Private identity documents are never stored (G-21 comment on document_key).
ALTER TABLE core.verification_checks ADD CONSTRAINT no_identity_document CHECK (kind <> 'identity' OR document_key IS NULL);

-- ───────────── uploads (G-42) ─────────────
-- The schema has nowhere to record that a file was requested, scanned and passed, for purposes other than listing media.
CREATE TABLE ops.uploads (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES core.users, purpose text NOT NULL,
  content_type text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  status text NOT NULL CHECK (status IN ('requested','processing','ready','rejected')),
  storage_key text, reject_reason text, created_at timestamptz NOT NULL, processed_at timestamptz,
  CONSTRAINT ready_has_key CHECK (status <> 'ready' OR storage_key IS NOT NULL)
);
CREATE INDEX idempotency_keys_age ON ops.idempotency_keys (created_at);
CREATE INDEX events_by_audience ON ops.domain_events USING gin (audience);

-- ───────────── application role ─────────────
-- Migrations run as the owner. The API and worker log in as a user that is a member of kribb_app.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kribb_app') THEN CREATE ROLE kribb_app NOLOGIN; END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
GRANT USAGE ON SCHEMA core, money, ops TO kribb_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA core, money, ops TO kribb_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA core, money, ops TO kribb_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA core, money, ops GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO kribb_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA core, money, ops GRANT USAGE, SELECT ON SEQUENCES TO kribb_app;
REVOKE UPDATE, DELETE, TRUNCATE ON money.ledger_entries, money.journals, money.partner_events, ops.audit_log FROM kribb_app;

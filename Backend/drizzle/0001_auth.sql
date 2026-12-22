-- Prompt 01: sign-in, profiles and verification.
-- Everything here is additive, so the previous release keeps working while this one rolls out.
-- Forward fix, not rollback: if something is wrong, ship 0002. Dropping these columns would lose the reuse history that
-- detects stolen refresh tokens and the state of open number changes.
-- New tables are readable and writable by kribb_app through the default privileges set in 0000.
-- Wrong tries per number (or staff account) and purpose. Keyed hashes only: no number or email is stored.
CREATE TABLE "core"."sign_in_limits" (
	"subject_hash" "bytea" NOT NULL,
	"purpose" text NOT NULL,
	"failed_at" timestamp with time zone[] DEFAULT '{}' NOT NULL,
	"paused_until" timestamp with time zone,
	CONSTRAINT "sign_in_limits_pkey" PRIMARY KEY("subject_hash","purpose"),
	CONSTRAINT "sign_in_limits_purpose_valid" CHECK (purpose = ANY (ARRAY['sign_in'::text, 'number_change'::text, 'step_up'::text, 'staff_password'::text, 'staff_totp'::text]))
);
--> statement-breakpoint
CREATE TABLE "ops"."staff_password_resets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"staff_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "core"."devices" ADD COLUMN "installation_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."devices" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."number_changes" ADD COLUMN "challenge_id" uuid;--> statement-breakpoint
-- Kept only until the old number has been warned, then cleared.
ALTER TABLE "core"."number_changes" ADD COLUMN "old_phone_enc" "bytea";--> statement-breakpoint
ALTER TABLE "core"."number_changes" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "core"."otp_challenges" ADD COLUMN "phone_enc" "bytea";--> statement-breakpoint
ALTER TABLE "core"."otp_challenges" ADD COLUMN "installation_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."otp_challenges" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."otp_challenges" ADD COLUMN "provider_ref" text;--> statement-breakpoint
ALTER TABLE "core"."otp_challenges" ADD COLUMN "delivery_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."sessions" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."staff_sessions" ADD COLUMN "previous_token_hashes" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."staff_sessions" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."staff_users" ADD COLUMN "totp_last_step" integer;--> statement-breakpoint
ALTER TABLE "core"."verification_checks" ADD COLUMN "warned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."staff_password_resets" ADD CONSTRAINT "staff_password_resets_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "ops"."staff_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "staff_password_resets_token" ON "ops"."staff_password_resets" USING btree ("token_hash");--> statement-breakpoint
ALTER TABLE "core"."number_changes" ADD CONSTRAINT "number_changes_challenge_id_fkey" FOREIGN KEY ("challenge_id") REFERENCES "core"."otp_challenges"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."otp_challenges" ADD CONSTRAINT "otp_challenges_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "core"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "devices_installation" ON "core"."devices" USING btree ("user_id","installation_id");--> statement-breakpoint
CREATE INDEX "devices_push_token" ON "core"."devices" USING btree ("push_token");--> statement-breakpoint
CREATE UNIQUE INDEX "number_changes_one_open" ON "core"."number_changes" USING btree ("user_id") WHERE status IN ('code_pending', 'selfie_pending', 'manual_review');--> statement-breakpoint
CREATE INDEX "number_changes_provider_ref" ON "core"."number_changes" USING btree ("provider_ref");--> statement-breakpoint
CREATE INDEX "otp_challenges_by_phone" ON "core"."otp_challenges" USING btree ("phone_hash","created_at");--> statement-breakpoint
CREATE INDEX "otp_challenges_provider_ref" ON "core"."otp_challenges" USING btree ("provider_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_refresh_token" ON "core"."sessions" USING btree ("refresh_token_hash");--> statement-breakpoint
CREATE INDEX "sessions_old_tokens" ON "core"."sessions" USING gin ("previous_token_hashes");--> statement-breakpoint
CREATE INDEX "sessions_by_user" ON "core"."sessions" USING btree ("user_id") WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE INDEX "sessions_by_device" ON "core"."sessions" USING btree ("device_id");--> statement-breakpoint
CREATE UNIQUE INDEX "staff_sessions_refresh_token" ON "ops"."staff_sessions" USING btree ("refresh_token_hash");--> statement-breakpoint
CREATE INDEX "staff_sessions_old_tokens" ON "ops"."staff_sessions" USING gin ("previous_token_hashes");--> statement-breakpoint
CREATE INDEX "staff_sessions_by_staff" ON "ops"."staff_sessions" USING btree ("staff_id") WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "verification_checks_one_pending" ON "core"."verification_checks" USING btree ("subject_type","subject_id","kind") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "verification_checks_by_subject" ON "core"."verification_checks" USING btree ("subject_id","kind");--> statement-breakpoint
CREATE INDEX "verification_checks_provider_ref" ON "core"."verification_checks" USING btree ("provider_ref");--> statement-breakpoint
CREATE INDEX "verification_checks_queue" ON "core"."verification_checks" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "verification_checks_expiry" ON "core"."verification_checks" USING btree ("expires_at") WHERE status = 'approved';--> statement-breakpoint
ALTER TABLE "core"."otp_challenges" ADD CONSTRAINT "otp_challenges_attempts_limit" CHECK (attempts <= 5);
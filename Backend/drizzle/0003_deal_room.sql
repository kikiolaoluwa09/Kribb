-- Prompt 03: mandates, deal room, bids and inspections. Adds columns, indexes and checks; drops and rewrites nothing.
-- Forward-fix: undoing it would lose the originals of masked messages and which reminders were sent. The code before it ignores all of this.
-- The status checks are the ones G-45 left to this module. They hold on existing rows because nothing wrote these tables before.
-- deal_messages.original_enc is encrypted and for case staff only; `body` is what the parties see.
ALTER TABLE "core"."bids" ADD COLUMN "reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."deal_messages" ADD COLUMN "masked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."deal_messages" ADD COLUMN "original_enc" "bytea";--> statement-breakpoint
ALTER TABLE "core"."deal_participants" ADD COLUMN "priority" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD COLUMN "suggestion_count" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD COLUMN "day_reminder_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD COLUMN "soon_reminder_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."mandates" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."mandates" ADD COLUMN "expiry_notice_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "bids_due" ON "core"."bids" USING btree ("expires_at") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "deals_by_listing" ON "core"."deals" USING btree ("listing_id");--> statement-breakpoint
CREATE INDEX "deals_by_mandate" ON "core"."deals" USING btree ("mandate_id");--> statement-breakpoint
CREATE INDEX "inspections_by_deal" ON "core"."inspections" USING btree ("deal_id");--> statement-breakpoint
CREATE INDEX "inspections_by_approver" ON "core"."inspections" USING btree ("approver_id","starts_at");--> statement-breakpoint
CREATE INDEX "inspections_unanswered" ON "core"."inspections" USING btree ("reply_by") WHERE status IN ('requested', 'suggested');--> statement-breakpoint
CREATE INDEX "inspections_upcoming" ON "core"."inspections" USING btree ("starts_at") WHERE status = 'confirmed';--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_inspection" ON "core"."inspections" USING btree ("deal_id") WHERE status IN ('requested', 'suggested', 'confirmed');--> statement-breakpoint
CREATE INDEX "mandate_applications_by_agent" ON "core"."mandate_applications" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "mandate_applications_offered" ON "core"."mandate_applications" USING btree ("offer_expires_at") WHERE status = 'offered';--> statement-breakpoint
CREATE INDEX "mandates_by_agent" ON "core"."mandates" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "mandates_by_landlord" ON "core"."mandates" USING btree ("landlord_id");--> statement-breakpoint
CREATE INDEX "mandates_ending" ON "core"."mandates" USING btree ("ends_on") WHERE status = 'active';--> statement-breakpoint
ALTER TABLE "core"."bids" ADD CONSTRAINT "bids_status_valid" CHECK (status IN ('active', 'superseded', 'withdrawn', 'accepted', 'expired', 'closed'));--> statement-breakpoint
ALTER TABLE "core"."bids" ADD CONSTRAINT "bids_annual_rent_positive" CHECK (annual_rent > 0);--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD CONSTRAINT "inspections_status_valid" CHECK (status IN ('requested', 'suggested', 'confirmed', 'declined', 'cancelled', 'lapsed', 'completed', 'no_show'));--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD CONSTRAINT "inspections_no_show_by_valid" CHECK (no_show_by IN ('renter', 'host'));--> statement-breakpoint
ALTER TABLE "core"."inspections" ADD CONSTRAINT "inspections_times_valid" CHECK (ends_at > starts_at);--> statement-breakpoint
ALTER TABLE "core"."mandate_applications" ADD CONSTRAINT "mandate_applications_status_valid" CHECK (status IN ('applied', 'shortlisted', 'offered', 'accepted', 'declined', 'lapsed', 'withdrawn', 'not_chosen'));--> statement-breakpoint
ALTER TABLE "core"."mandates" ADD CONSTRAINT "mandates_dates_valid" CHECK (ends_on >= starts_on);

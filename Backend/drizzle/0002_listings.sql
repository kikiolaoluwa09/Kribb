-- Prompt 02: listings, review and discovery. Adds columns, indexes, checks and three tables; drops and rewrites nothing.
-- Forward-fix: undoing it would lose documents, saved-search matches and the holds that deals rely on. The code before it ignores all of this.
-- New tables are readable and writable by kribb_app through the default privileges set in 0000.
-- listing_activity: one row per thing that happened, until the hourly roll-up. `source` stops double counting and holds no user ID.
CREATE TABLE "core"."listing_activity" (
	"source" text PRIMARY KEY NOT NULL,
	"listing_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"rolled_up_at" timestamp with time zone,
	CONSTRAINT "listing_activity_kind_valid" CHECK (kind IN ('view', 'save', 'enquiry', 'offer'))
);
--> statement-breakpoint
CREATE TABLE "core"."listing_documents" (
	"media_id" uuid PRIMARY KEY NOT NULL,
	"listing_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"issued_on" date,
	"address_hash" "bytea" NOT NULL,
	"check_id" uuid,
	"reject_reason" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "listing_documents_kind_valid" CHECK (kind IN ('ownership', 'landlord_id', 'utility_bill'))
);
--> statement-breakpoint
CREATE TABLE "core"."saved_search_matches" (
	"search_id" uuid NOT NULL,
	"listing_id" uuid NOT NULL,
	"matched_at" timestamp with time zone NOT NULL,
	"notified_at" timestamp with time zone,
	CONSTRAINT "saved_search_matches_pkey" PRIMARY KEY("search_id","listing_id")
);
--> statement-breakpoint
ALTER TABLE "core"."listing_media" ADD COLUMN "uploaded_by" uuid;--> statement-breakpoint
ALTER TABLE "core"."listing_media" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."listing_media" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."listing_media" ADD COLUMN "provider_ref" text;--> statement-breakpoint
ALTER TABLE "core"."listing_media" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "core"."listing_reports" ADD COLUMN "handled_by" uuid;--> statement-breakpoint
ALTER TABLE "core"."listing_reports" ADD COLUMN "handled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "submitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "review_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "review_reasons" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "review_note" text;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "availability_stage" text;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "paused_for_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "held_by_deal_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "agent_commission_bps" integer;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "agent_commission_payer" text;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "checks" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "search_text" text;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "geocode_status" text;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "geocode_distance_m" integer;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD COLUMN "nearby" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."saved_searches" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."uploads" ADD COLUMN "width" integer;--> statement-breakpoint
ALTER TABLE "ops"."uploads" ADD COLUMN "height" integer;--> statement-breakpoint
ALTER TABLE "core"."listing_activity" ADD CONSTRAINT "listing_activity_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "core"."listings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."listing_documents" ADD CONSTRAINT "listing_documents_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "core"."listings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."listing_documents" ADD CONSTRAINT "listing_documents_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "ops"."uploads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."saved_search_matches" ADD CONSTRAINT "saved_search_matches_search_id_fkey" FOREIGN KEY ("search_id") REFERENCES "core"."saved_searches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."saved_search_matches" ADD CONSTRAINT "saved_search_matches_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "core"."listings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "listing_activity_waiting" ON "core"."listing_activity" USING btree ("at") WHERE rolled_up_at IS NULL;--> statement-breakpoint
CREATE INDEX "listing_activity_done" ON "core"."listing_activity" USING btree ("rolled_up_at") WHERE rolled_up_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "listing_documents_by_listing" ON "core"."listing_documents" USING btree ("listing_id","kind","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "saved_search_matches_waiting" ON "core"."saved_search_matches" USING btree ("search_id") WHERE notified_at IS NULL;--> statement-breakpoint
ALTER TABLE "core"."listing_media" ADD CONSTRAINT "listing_media_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "core"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."listing_reports" ADD CONSTRAINT "listing_reports_handled_by_fkey" FOREIGN KEY ("handled_by") REFERENCES "ops"."staff_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD CONSTRAINT "listings_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "core"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."listings" ADD CONSTRAINT "listings_held_by_deal_id_fkey" FOREIGN KEY ("held_by_deal_id") REFERENCES "core"."deals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "listing_edit_log_by_listing" ON "core"."listing_edit_log" USING btree ("listing_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "listing_media_by_listing" ON "core"."listing_media" USING btree ("listing_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "listing_media_one_video" ON "core"."listing_media" USING btree ("listing_id") WHERE kind = 'video' AND removed_at IS NULL AND status <> 'failed';--> statement-breakpoint
CREATE UNIQUE INDEX "listing_reports_one_open" ON "core"."listing_reports" USING btree ("listing_id","reporter_id") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "listing_reports_queue" ON "core"."listing_reports" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "listings_live_recent" ON "core"."listings" USING btree ("refreshed_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE status = 'live';--> statement-breakpoint
CREATE INDEX "listings_live_rent" ON "core"."listings" USING btree ("annual_rent","id") WHERE status = 'live';--> statement-breakpoint
CREATE INDEX "listings_search_text" ON "core"."listings" USING gin ("search_text" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "listings_by_owner" ON "core"."listings" USING btree ("owner_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "listings_review_queue" ON "core"."listings" USING btree ("review_due_at","id") WHERE status = 'in_review' AND approved_at IS NULL;--> statement-breakpoint
CREATE INDEX "listings_early_access" ON "core"."listings" USING btree ("early_access_until") WHERE early_access_until IS NOT NULL;--> statement-breakpoint
CREATE INDEX "listings_availability" ON "core"."listings" USING btree ("availability_confirmed_at") WHERE status = 'live';--> statement-breakpoint
CREATE INDEX "recent_searches_by_user" ON "core"."recent_searches" USING btree ("user_id","searched_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "saved_searches_by_user" ON "core"."saved_searches" USING btree ("user_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
ALTER TABLE "core"."listing_media" ADD CONSTRAINT "listing_media_kind_valid" CHECK (kind IN ('photo', 'video'));--> statement-breakpoint
ALTER TABLE "core"."listing_reports" ADD CONSTRAINT "listing_reports_status_valid" CHECK (status IN ('open', 'actioned', 'dismissed'));--> statement-breakpoint
ALTER TABLE "core"."listings" ADD CONSTRAINT "listings_bedrooms_valid" CHECK (bedrooms BETWEEN 0 AND 4);--> statement-breakpoint
ALTER TABLE "core"."listings" ADD CONSTRAINT "listings_private_minimum_valid" CHECK (private_minimum > 0);--> statement-breakpoint
ALTER TABLE "core"."listings" ADD CONSTRAINT "listings_availability_stage_valid" CHECK (availability_stage IN ('nudged', 'stale'));--> statement-breakpoint
ALTER TABLE "core"."listings" ADD CONSTRAINT "listings_geocode_status_valid" CHECK (geocode_status IN ('pending', 'done', 'not_found'));--> statement-breakpoint
ALTER TABLE "core"."listings" ADD CONSTRAINT "listings_agent_terms_valid" CHECK (num_nonnulls(agent_id, agent_commission_bps, agent_commission_payer) IN (0, 3) AND agent_commission_payer IN ('renter', 'landlord') AND agent_commission_bps BETWEEN 0 AND 10000);--> statement-breakpoint
ALTER TABLE "core"."saved_searches" ADD CONSTRAINT "saved_searches_alert_mode_valid" CHECK (alert_mode IN ('instant', 'daily'));
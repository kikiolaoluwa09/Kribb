-- Prompt 06: cases, evidence and decisions. Adds three tables, columns, indexes, checks and one trigger. Rewrites no rows.
-- Forward-fix: undoing it would lose who replied, who asked for a review and which decisions were carried out, so fix forward.
-- case_evidence.file_keys is dropped: nothing ever wrote it, and case_evidence_files replaces it.
-- one_open_case now follows G-02. A decided case no longer counts as open while its review window runs.
CREATE TABLE "ops"."case_evidence_files" (
	"media_id" uuid PRIMARY KEY NOT NULL,
	"evidence_id" uuid NOT NULL,
	"caption" text,
	"position" smallint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ops"."case_parties" (
	"case_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"must_reply" boolean NOT NULL,
	"replied_at" timestamp with time zone,
	"review_requested_at" timestamp with time zone,
	"review_reason" text,
	CONSTRAINT "case_parties_pkey" PRIMARY KEY("case_id","user_id"),
	CONSTRAINT "case_parties_role_valid" CHECK (role = ANY (ARRAY['renter'::text, 'landlord'::text, 'agent'::text, 'subject'::text]))
);
--> statement-breakpoint
CREATE TABLE "ops"."staff_relations" (
	"staff_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "staff_relations_pkey" PRIMARY KEY("staff_id","user_id")
);
--> statement-breakpoint
DROP INDEX "ops"."one_open_case";--> statement-breakpoint
ALTER TABLE "ops"."case_messages" ALTER COLUMN "sender_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."case_decisions" ADD COLUMN "approval_reason" text;--> statement-breakpoint
ALTER TABLE "ops"."case_decisions" ADD COLUMN "hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."case_decisions" ADD COLUMN "carried_out_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."case_decisions" ADD COLUMN "superseded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "raised_role" text;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "security_reason" text;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "source_id" uuid;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "priority" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "review_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "warned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."cases" ADD COLUMN "close_reason" text;--> statement-breakpoint
ALTER TABLE "ops"."evidence_requests" ADD COLUMN "lapsed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."evidence_requests" ADD COLUMN "requested_by" uuid;--> statement-breakpoint
ALTER TABLE "ops"."evidence_requests" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."case_evidence_files" ADD CONSTRAINT "case_evidence_files_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "ops"."case_evidence"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."case_evidence_files" ADD CONSTRAINT "case_evidence_files_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "ops"."uploads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."case_parties" ADD CONSTRAINT "case_parties_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "ops"."cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."case_parties" ADD CONSTRAINT "case_parties_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "core"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."staff_relations" ADD CONSTRAINT "staff_relations_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "ops"."staff_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."staff_relations" ADD CONSTRAINT "staff_relations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "core"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "case_evidence_files_by_evidence" ON "ops"."case_evidence_files" USING btree ("evidence_id");--> statement-breakpoint
CREATE INDEX "case_parties_by_user" ON "ops"."case_parties" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "audit_log_by_entity" ON "ops"."audit_log" USING btree ("entity","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_standing_decision" ON "ops"."case_decisions" USING btree ("case_id","kind") WHERE approval_status <> 'rejected'::text;--> statement-breakpoint
CREATE INDEX "case_evidence_by_case" ON "ops"."case_evidence" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "case_messages_by_case" ON "ops"."case_messages" USING btree ("case_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_case_per_security_event" ON "ops"."cases" USING btree ("security_reason","source_id") WHERE source_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "cases_by_deal" ON "ops"."cases" USING btree ("deal_id");--> statement-breakpoint
CREATE INDEX "evidence_requests_by_case" ON "ops"."evidence_requests" USING btree ("case_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_case" ON "ops"."cases" USING btree ("deal_id") WHERE status = ANY (ARRAY['awaiting_reply'::text, 'evidence_requested'::text, 'ready_to_decide'::text]);--> statement-breakpoint
ALTER TABLE "ops"."case_evidence" DROP COLUMN "file_keys";--> statement-breakpoint
ALTER TABLE "ops"."case_decisions" ADD CONSTRAINT "case_decisions_outcome_valid" CHECK (outcome = ANY (ARRAY['release'::text, 'refund'::text, 'not_upheld'::text]));--> statement-breakpoint
ALTER TABLE "ops"."case_messages" ADD CONSTRAINT "case_messages_sender_known" CHECK ((sender_type = 'system'::text) = (sender_id IS NULL));--> statement-breakpoint
-- FR-14.4: what was decided, why and by whom never changes. A new decision or a review is a new row.
CREATE FUNCTION ops.guard_case_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'case decisions are never deleted'; END IF;
  IF (NEW.id, NEW.case_id, NEW.kind, NEW.outcome, NEW.refund_amount, NEW.reason, NEW.decided_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.case_id, OLD.kind, OLD.outcome, OLD.refund_amount, OLD.reason, OLD.decided_by, OLD.created_at)
  THEN RAISE EXCEPTION 'a written case decision is immutable'; END IF;
  IF OLD.approval_status <> 'pending' AND NEW.approval_status <> OLD.approval_status THEN RAISE EXCEPTION 'this decision has already been checked'; END IF;
  IF OLD.carried_out_at IS NOT NULL AND NEW.carried_out_at IS DISTINCT FROM OLD.carried_out_at THEN RAISE EXCEPTION 'this decision has already been carried out'; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER guard_case_decision BEFORE UPDATE OR DELETE ON ops.case_decisions FOR EACH ROW EXECUTE FUNCTION ops.guard_case_decision();

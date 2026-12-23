-- Prompt 04: versioned terms. Adds indexes, checks and one trigger; drops and rewrites nothing.
-- Forward-fix: to undo it, drop trigger frozen_terms, function core.guard_terms(), the two indexes and the three checks. No data is lost.
-- The checks hold on existing rows because nothing wrote this table before.
CREATE UNIQUE INDEX "one_pending_terms" ON "core"."terms_versions" USING btree ("deal_id") WHERE status = 'pending_landlord';--> statement-breakpoint
CREATE INDEX "terms_without_agreement" ON "core"."terms_versions" USING btree ("created_at") WHERE agreement_doc_key IS NULL;--> statement-breakpoint
ALTER TABLE "core"."terms_versions" ADD CONSTRAINT "terms_versions_totals_valid" CHECK (version > 0 AND renter_total >= 0 AND landlord_net >= 0);--> statement-breakpoint
ALTER TABLE "core"."terms_versions" ADD CONSTRAINT "terms_versions_approval_valid" CHECK (status NOT IN ('approved', 'agreed') OR landlord_approved_at IS NOT NULL);--> statement-breakpoint
ALTER TABLE "core"."terms_versions" ADD CONSTRAINT "terms_versions_agreement_valid" CHECK (status <> 'agreed' OR renter_agreed_at IS NOT NULL);--> statement-breakpoint
-- R7, R8: what was priced never changes. Only the status moves, and each date and the agreement are set once.
CREATE FUNCTION core.guard_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'terms versions are never deleted'; END IF;
  IF (NEW.deal_id, NEW.version, NEW.proposed_by, NEW.lines, NEW.renter_total, NEW.landlord_net, NEW.config_snapshot, NEW.tenancy_start, NEW.tenancy_end, NEW.created_at)
     IS DISTINCT FROM (OLD.deal_id, OLD.version, OLD.proposed_by, OLD.lines, OLD.renter_total, OLD.landlord_net, OLD.config_snapshot, OLD.tenancy_start, OLD.tenancy_end, OLD.created_at)
  THEN RAISE EXCEPTION 'terms versions are frozen: write a new version'; END IF;
  IF (OLD.agreement_doc_key IS NOT NULL AND NEW.agreement_doc_key IS DISTINCT FROM OLD.agreement_doc_key)
     OR (OLD.landlord_approved_at IS NOT NULL AND NEW.landlord_approved_at IS DISTINCT FROM OLD.landlord_approved_at)
     OR (OLD.renter_agreed_at IS NOT NULL AND NEW.renter_agreed_at IS DISTINCT FROM OLD.renter_agreed_at)
  THEN RAISE EXCEPTION 'an agreement, approval or acceptance is set once'; END IF;
  IF OLD.status = 'declined' AND NEW.status <> 'declined' THEN RAISE EXCEPTION 'declined terms stay declined'; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER frozen_terms BEFORE UPDATE OR DELETE ON core.terms_versions FOR EACH ROW EXECUTE FUNCTION core.guard_terms();

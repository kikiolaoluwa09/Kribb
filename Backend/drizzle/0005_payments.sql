-- Prompt 05: payments, held funds and payouts. Adds two tables, columns, indexes and checks. Rewrites no rows.
-- Forward-fix: undoing it would lose which payout attempt moved which money, so fix forward. To run older code against it, drop the
-- NOT NULLs added below; the older code never writes these tables.
-- The new NOT NULL columns and the checks hold on existing rows because nothing wrote these tables before.
-- payments.payer_id may be empty only for money from an unknown payment (G-47).
CREATE SEQUENCE "money"."receipt_ref_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "core"."move_in_notices" (
	"deal_id" uuid NOT NULL,
	"day" smallint NOT NULL,
	"case_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "move_in_notices_pkey" PRIMARY KEY("deal_id","day"),
	CONSTRAINT "move_in_notices_day_check" CHECK ((day >= 1) AND (day <= 4))
);
--> statement-breakpoint
CREATE TABLE "money"."payout_freezes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "money"."refunds" DROP CONSTRAINT "refunds_reason_valid";--> statement-breakpoint
ALTER TABLE "money"."payments" ALTER COLUMN "payer_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD COLUMN "refund_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD COLUMN "deal_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD COLUMN "party" text NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD COLUMN "method" text NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD COLUMN "partner_ref" text;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD COLUMN "created_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD COLUMN "recovered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."deal_cancellations" ADD COLUMN "answer_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "money"."payments" ADD COLUMN "origin_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "money"."payments" ADD COLUMN "processing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "money"."payments" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "money"."payments" ADD COLUMN "renter_told_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "money"."payments" ADD COLUMN "finance_told_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "money"."payout_accounts" ADD COLUMN "created_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD COLUMN "attempt" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD COLUMN "idempotency_key" text NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD COLUMN "take_back_ref" text;--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD COLUMN "resend_ref" text;--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD COLUMN "created_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_items" ADD COLUMN "ref" text NOT NULL;--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_items" ADD COLUMN "approval_id" uuid;--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_items" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_items" ADD COLUMN "created_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."refunds" ADD COLUMN "deal_id" uuid;--> statement-breakpoint
ALTER TABLE "money"."refunds" ADD COLUMN "attempt" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "money"."transfers" ADD COLUMN "payout_account_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."move_in_notices" ADD CONSTRAINT "move_in_notices_deal_id_fkey" FOREIGN KEY ("deal_id") REFERENCES "core"."deals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money"."payout_freezes" ADD CONSTRAINT "payout_freezes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "core"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payout_freezes_by_user" ON "money"."payout_freezes" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD CONSTRAINT "commission_recoveries_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "money"."refunds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD CONSTRAINT "commission_recoveries_deal_id_fkey" FOREIGN KEY ("deal_id") REFERENCES "core"."deals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money"."payments" ADD CONSTRAINT "payments_origin_payment_id_fkey" FOREIGN KEY ("origin_payment_id") REFERENCES "money"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_items" ADD CONSTRAINT "reconciliation_items_approval_id_fkey" FOREIGN KEY ("approval_id") REFERENCES "ops"."approval_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money"."refunds" ADD CONSTRAINT "refunds_deal_id_fkey" FOREIGN KEY ("deal_id") REFERENCES "core"."deals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money"."transfers" ADD CONSTRAINT "transfers_payout_account_id_fkey" FOREIGN KEY ("payout_account_id") REFERENCES "money"."payout_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_cancellation" ON "core"."deal_cancellations" USING btree ("deal_id") WHERE status = 'pending'::text;--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_deal_payment" ON "money"."payments" USING btree ("deal_id") WHERE ((purpose = 'deal'::text) AND (status = ANY (ARRAY['reserved'::text, 'awaiting_transfer'::text, 'processing'::text])));--> statement-breakpoint
CREATE INDEX "payments_by_payer" ON "money"."payments" USING btree ("payer_id","id");--> statement-breakpoint
CREATE INDEX "payments_unfinished" ON "money"."payments" USING btree ("created_at") WHERE (status = ANY (ARRAY['reserved'::text, 'awaiting_transfer'::text, 'processing'::text]));--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_payout" ON "money"."payouts" USING btree ("transfer_id") WHERE (status <> ALL (ARRAY['failed'::text, 'returned'::text]));--> statement-breakpoint
CREATE INDEX "payouts_by_recipient" ON "money"."payouts" USING btree ("recipient_id");--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD CONSTRAINT "commission_recoveries_refund_id_payout_id_key" UNIQUE("refund_id","payout_id");--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD CONSTRAINT "payouts_idempotency_key_key" UNIQUE("idempotency_key");--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD CONSTRAINT "payouts_partner_ref_key" UNIQUE("partner_ref");--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD CONSTRAINT "payouts_transfer_id_attempt_key" UNIQUE("transfer_id","attempt");--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_items" ADD CONSTRAINT "reconciliation_items_kind_ref_key" UNIQUE("kind","ref");--> statement-breakpoint
ALTER TABLE "money"."refunds" ADD CONSTRAINT "refunds_partner_ref_key" UNIQUE("partner_ref");--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD CONSTRAINT "commission_recoveries_status_valid" CHECK (status = ANY (ARRAY['owed'::text, 'recovered'::text]));--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD CONSTRAINT "commission_recoveries_method_valid" CHECK (method = ANY (ARRAY['offset_future_payouts'::text, 'partner_request'::text, 'manual'::text]));--> statement-breakpoint
ALTER TABLE "money"."commission_recoveries" ADD CONSTRAINT "commission_recoveries_party_valid" CHECK (party = ANY (ARRAY['landlord'::text, 'agent'::text, 'kribb'::text]));--> statement-breakpoint
ALTER TABLE "money"."payments" ADD CONSTRAINT "payments_payer_known" CHECK (payer_id IS NOT NULL OR purpose = 'unmatched'::text);--> statement-breakpoint
ALTER TABLE "money"."payments" ADD CONSTRAINT "payments_status_valid" CHECK (status = ANY (ARRAY['reserved'::text, 'awaiting_transfer'::text, 'processing'::text, 'confirmed'::text, 'failed'::text, 'returned'::text, 'expired'::text]));--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD CONSTRAINT "payouts_amount_check" CHECK (amount > 0);--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD CONSTRAINT "payouts_recipient_role_check" CHECK (recipient_role = ANY (ARRAY['landlord'::text, 'agent'::text, 'kribb'::text]));--> statement-breakpoint
ALTER TABLE "money"."payouts" ADD CONSTRAINT "payouts_status_valid" CHECK (status = ANY (ARRAY['pending_release'::text, 'queued'::text, 'moving'::text, 'instructed'::text, 'processing'::text, 'paid'::text, 'failed'::text, 'returned'::text]));--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_items" ADD CONSTRAINT "reconciliation_items_status_valid" CHECK (status = ANY (ARRAY['open'::text, 'awaiting_approval'::text, 'resolved'::text]));--> statement-breakpoint
ALTER TABLE "ops"."reconciliation_runs" ADD CONSTRAINT "reconciliation_runs_status_valid" CHECK (status = ANY (ARRAY['running'::text, 'matched'::text, 'mismatched'::text]));--> statement-breakpoint
ALTER TABLE "money"."refunds" ADD CONSTRAINT "refunds_status_valid" CHECK (status = ANY (ARRAY['awaiting_recovery'::text, 'pending'::text, 'instructed'::text, 'processing'::text, 'succeeded'::text, 'failed'::text]));--> statement-breakpoint
ALTER TABLE "money"."refunds" ADD CONSTRAINT "refunds_reason_valid" CHECK (reason = ANY (ARRAY['case_decision'::text, 'cancellation'::text, 'duplicate'::text, 'late'::text, 'wrong_amount'::text, 'name_mismatch'::text, 'unknown_payment'::text]));--> statement-breakpoint
-- R1, R2, R14: what is held for or owed to someone can't go below zero, so the same money can't be paid out twice.
CREATE OR REPLACE FUNCTION money.check_journal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad bigint; owed bigint;
BEGIN
  SELECT coalesce(sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END),0) INTO bad
    FROM money.ledger_entries WHERE journal_id = NEW.journal_id;
  IF bad <> 0 THEN RAISE EXCEPTION 'journal % does not balance (off by % kobo)', NEW.journal_id, bad; END IF;
  IF NEW.account LIKE 'held:%' OR NEW.account LIKE 'payable:%' OR NEW.account LIKE 'refund_payable:%' OR NEW.account LIKE 'suspense:payment:%' THEN
    SELECT coalesce(sum(CASE direction WHEN 'credit' THEN amount ELSE -amount END),0) INTO owed
      FROM money.ledger_entries WHERE account = NEW.account;
    IF owed < 0 THEN RAISE EXCEPTION 'account % would go below zero (% kobo)', NEW.account, owed; END IF;
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
-- G-18: a refund's status only moves forward. A failed one is retried as a new row (G-49).
CREATE FUNCTION money.refund_moves_forward() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE steps text[] := ARRAY['awaiting_recovery', 'pending', 'instructed', 'processing', 'succeeded'];
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF OLD.status IN ('succeeded', 'failed') OR (NEW.status <> 'failed' AND array_position(steps, NEW.status) < array_position(steps, OLD.status))
  THEN RAISE EXCEPTION 'a refund only moves forward (% to %)', OLD.status, NEW.status; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER refund_moves_forward BEFORE UPDATE OF status ON money.refunds FOR EACH ROW EXECUTE FUNCTION money.refund_moves_forward();--> statement-breakpoint
-- R14: who gets how much is fixed when it is written. A paid payout can only be returned by the bank.
CREATE FUNCTION money.guard_payout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME; END IF;
  IF (NEW.id, NEW.release_id, NEW.recipient_id, NEW.recipient_role, NEW.amount, NEW.idempotency_key)
     IS DISTINCT FROM (OLD.id, OLD.release_id, OLD.recipient_id, OLD.recipient_role, OLD.amount, OLD.idempotency_key)
  THEN RAISE EXCEPTION '% money fields are immutable', TG_TABLE_NAME; END IF;
  IF OLD.status = 'paid' AND NEW.status NOT IN ('paid', 'returned') THEN RAISE EXCEPTION 'a paid payout can only be returned'; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER guard_payout BEFORE UPDATE OR DELETE ON money.payouts FOR EACH ROW EXECUTE FUNCTION money.guard_payout();--> statement-breakpoint
CREATE TRIGGER guard_transfer BEFORE UPDATE OR DELETE ON money.transfers FOR EACH ROW EXECUTE FUNCTION money.guard_payout();

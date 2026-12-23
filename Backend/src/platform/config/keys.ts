import { z } from 'zod';
import { bps, kobo } from '../money/index.js';

const rate = z.int().min(0).max(10_000).transform((n) => bps(n));
const count = z.int().nonnegative();
const amount = z.int().nonnegative().transform((n) => kobo(n));

const plan = z.strictObject({
  code: z.string(), family: z.enum(['renter', 'landlord', 'agent', 'seat', 'boost_pack']), enabled: z.boolean(),
  /** null while the price is unknown. An enabled plan must have prices. */
  prices: z.array(z.strictObject({ length_days: count, amount })).nullable(),
  limits: z.strictObject({ live_listings: count.nullable(), boosts_per_30d: count, refresh_slots: count, seats: count }).nullable(),
}).refine((p) => !p.enabled || p.prices !== null, 'an enabled plan needs prices');
export type PlanConfig = z.infer<typeof plan>;

/** Every config key, with the shape its value must have. Modules add theirs here. */
export const CONFIG_KEYS = {
  'fees.agent_commission_bps': rate,
  'fees.agent_commission_payer': z.enum(['renter', 'landlord']),
  'fees.commission_cap_bps': rate.nullable(),
  'fees.renter_service_fee_bps': rate,
  'fees.landlord_agent_deal_bps': rate,
  'fees.direct_bps': z.strictObject({ free: rate, plus: rate, pro: rate }),
  'deal.offer_floor_bps': rate,
  'deal.pay_by_hours': count,
  'deal.terms_change_restarts_pay_by': z.boolean(),
  'deal.require_confirmed_inspection_before_payment': z.boolean(),
  'release.case_decision_second_check_without_both_confirmations': z.boolean(),
  'case.reply_working_days': count,
  'case.decide_working_days': count,
  'case.review_window_days': count,
  'case.review_decide_working_days': count,
  'case.decision_hold_days': count,
  'money.maker_checker_threshold_kobo': amount,
  'payout.security_wait_hours': count,
  /** Minutes in processing before we ask the partner, tell the renter and tell finance. */
  'payment.follow_up_minutes': z.strictObject({ ask_partner: count, tell_renter: count, tell_finance: count }),
  /** How long a landlord has to answer a renter who wants to cancel. */
  'cancellation.answer_working_days': count,
  /** After this many failed tries a refund waits for finance. */
  'refund.max_attempts': z.int().min(1).max(10),
  'listing.min_photos': count,
  'listing.max_photos': count,
  /** Metres to look around for homes like this one, and how far apart the rents may be. */
  'listing.similar': z.strictObject({ radius_m: z.int().min(500).max(50_000), rent_spread_bps: z.int().min(0).max(10_000) }),
  'listing.max_saved_searches': count,
  'listing.early_access_hours': count,
  'listing.nudge_days': count,
  'listing.stale_days': count,
  'listing.pause_days': count,
  /** Hours to review a listing. `fast` is for landlords whose plan includes it (A19). */
  'listing.review_hours': z.strictObject({ standard: count, fast: count }),
  /** How far the public pin sits from the real one, in metres. */
  'listing.public_pin_offset_m': z.strictObject({ min: z.int().min(100), max: z.int().max(1_000) }).refine((v) => v.min < v.max, 'min must be below max'),
  'listing.features': z.array(z.strictObject({ code: z.string().regex(/^[a-z0-9_]{2,40}$/), label: z.string().min(2).max(60) })),
  'mandate.offer_hours': count,
  'mandate.default_months': count,
  'mandate.max_months': z.int().min(1).max(60),
  /** Days before a mandate ends that both sides are told. */
  'mandate.expiry_notice_days': count,
  /** Days a chat stays readable after a deal closes without payment. */
  'deal.chat_days_after_close': count,
  /** Days from today that an offer's move-in date may fall on. */
  'bid.move_in_days': z.strictObject({ min: count, max: count }).refine((v) => v.min <= v.max, 'min must not be above max'),
  'bid.remind_hours': count,
  'inspection.rules': z.strictObject({
    grid_minutes: z.int().min(5).max(60), duration_minutes: z.int().min(15).max(240), min_notice_minutes: count, max_days_ahead: z.int().min(1).max(90),
    /** For a request made too late for 18:00 the day before (A18). */
    late_reply_minutes: z.int().min(5), complete_after_minutes: count, max_suggestions: z.int().min(1).max(10),
  }),
  'boost.credits': z.array(z.strictObject({ days: count, credits: count })),
  'boost.max_sponsored_ratio': z.strictObject({ sponsored: count, of: count }),
  'vat.rate_bps': rate,
  'plans.catalogue': z.array(plan),
  'policy.custody': z.strictObject({
    confirmed: z.boolean(),
    labels: z.strictObject({ held: z.string(), released: z.string(), refunding: z.string() }),
  }),
  'policy.post_payout_recovery': z.strictObject({
    confirmed: z.boolean(), refund_renter_now: z.boolean(),
    method: z.enum(['offset_future_payouts', 'partner_request', 'manual']), sanctions_after_days: count.nullable(),
  }),
  'policy.fee_vat': z.strictObject({ confirmed: z.boolean(), treatment: z.enum(['inclusive', 'none']), show_on_receipt: z.boolean() }),
  'app.min_version': z.string().regex(/^\d+\.\d+\.\d+$/),
  'app.legal_versions': z.strictObject({ terms: z.string(), privacy: z.string() }),
  'app.flags': z.record(z.string(), z.boolean()),
} as const;

export type ConfigKey = keyof typeof CONFIG_KEYS;
export type ConfigValue<K extends ConfigKey> = z.output<(typeof CONFIG_KEYS)[K]>;
export type ConfigInput<K extends ConfigKey> = z.input<(typeof CONFIG_KEYS)[K]>;

import type { ConfigInput, ConfigKey } from './keys.js';

const plan = (code: string, family: ConfigInput<'plans.catalogue'>[number]['family']) =>
  ({ code, family, enabled: false, prices: null, limits: null });

/** Starting values. Later changes go through maker-checker (prompt 12), never through this file. */
export const CONFIG_SEED: { [K in ConfigKey]: ConfigInput<K> } = {
  'fees.agent_commission_bps': 1000,
  'fees.agent_commission_payer': 'renter',
  'fees.commission_cap_bps': null, // G-33
  'fees.renter_service_fee_bps': 200,
  'fees.landlord_agent_deal_bps': 150,
  'fees.direct_bps': { free: 400, plus: 300, pro: 200 },
  'deal.offer_floor_bps': 7500,
  'deal.pay_by_hours': 36,
  'deal.terms_change_restarts_pay_by': false, // G-10
  'deal.require_confirmed_inspection_before_payment': true, // G-37
  'release.case_decision_second_check_without_both_confirmations': true, // G-01
  'case.reply_working_days': 2,
  'case.decide_working_days': 5,
  'case.review_window_days': 7,
  'case.review_decide_working_days': 5, // G-34
  'case.decision_hold_days': 0, // G-34
  'money.maker_checker_threshold_kobo': 500_000_000,
  'payout.security_wait_hours': 48,
  'payment.follow_up_minutes': { ask_partner: 15, tell_renter: 60, tell_finance: 120 },
  'cancellation.answer_working_days': 2,
  'refund.max_attempts': 3,
  'listing.min_photos': 5,
  'listing.max_photos': 30,
  'listing.similar': { radius_m: 5_000, rent_spread_bps: 3_000 },
  'listing.max_saved_searches': 20,
  'listing.early_access_hours': 24,
  'listing.nudge_days': 12,
  'listing.stale_days': 14,
  'listing.pause_days': 30,
  'listing.review_hours': { standard: 72, fast: 48 }, // A19
  'listing.public_pin_offset_m': { min: 250, max: 350 },
  // G-66: the spec's own list was not supplied.
  'listing.features': [
    ['parking', 'Parking'], ['water', 'Steady water supply'], ['borehole', 'Borehole'], ['prepaid_meter', 'Prepaid meter'], ['generator', 'Shared generator'], ['inverter', 'Inverter or solar'],
    ['security', 'Security guard'], ['gated_estate', 'Gated estate'], ['cctv', 'CCTV'], ['air_conditioning', 'Air conditioning'], ['fitted_kitchen', 'Fitted kitchen'], ['wardrobes', 'Built-in wardrobes'],
    ['ensuite', 'Ensuite bedrooms'], ['balcony', 'Balcony'], ['furnished', 'Furnished'], ['serviced', 'Serviced'], ['lift', 'Lift'], ['gym', 'Gym'], ['pool', 'Swimming pool'], ['pets_allowed', 'Pets allowed'],
  ].map(([code, label]) => ({ code: code!, label: label! })),
  'mandate.offer_hours': 48,
  'mandate.default_months': 3,
  'mandate.max_months': 24,
  'mandate.expiry_notice_days': 7,
  'deal.chat_days_after_close': 90,
  'bid.move_in_days': { min: 1, max: 180 },
  'bid.remind_hours': 3,
  'inspection.rules': { grid_minutes: 15, duration_minutes: 30, min_notice_minutes: 120, max_days_ahead: 60, late_reply_minutes: 120, complete_after_minutes: 60, max_suggestions: 3 },
  'boost.credits': [{ days: 3, credits: 1 }, { days: 7, credits: 2 }],
  'boost.max_sponsored_ratio': { sponsored: 1, of: 5 },
  'vat.rate_bps': 750,
  // G-40: the 5.3 price table is not in prompt 00, so every paid plan stays disabled until 07 seeds real prices.
  // Agent Plus, agent Premium and boost packs stay disabled after that too (G-28).
  'plans.catalogue': [
    plan('renter_priority', 'renter'), plan('landlord_plus', 'landlord'), plan('landlord_pro', 'landlord'),
    plan('agent_plus', 'agent'), plan('agent_pro', 'agent'), plan('agent_premium', 'agent'), plan('seat', 'seat'), plan('boost_pack', 'boost_pack'),
  ],
  'policy.custody': {
    confirmed: false,
    labels: {
      held: 'held in Kribb’s account at Bachs, our licensed payment partner',
      released: 'released by Bachs, our licensed payment partner',
      refunding: 'being refunded by Bachs, our licensed payment partner',
    },
  },
  'policy.post_payout_recovery': { confirmed: false, refund_renter_now: false, method: 'offset_future_payouts', sanctions_after_days: 30 },
  'policy.fee_vat': { confirmed: false, treatment: 'inclusive', show_on_receipt: false },
  'app.min_version': '1.0.0',
  'app.legal_versions': { terms: '2026-01', privacy: '2026-01' },
  'app.flags': {},
};

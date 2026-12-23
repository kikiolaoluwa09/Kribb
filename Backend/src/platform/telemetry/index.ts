import * as Sentry from '@sentry/node';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** Requests, breadcrumbs and error messages can quote phone numbers and addresses, so only the type and stack leave. */
export const scrubSentryEvent = <E extends Sentry.Event>(event: E): E => {
  delete event.request; delete event.user; delete event.breadcrumbs; delete event.message; delete event.extra;
  for (const e of event.exception?.values ?? []) delete e.value;
  return event;
};

export type Telemetry = ReturnType<typeof createTelemetry>;

/** Metrics are per app instance, so tests don't share a global registry. Alerts on them: ops/alerts.yml. */
export const createTelemetry = (opts: { sentryDsn?: string | undefined; environment: string; defaults?: boolean }) => {
  const registry = new Registry();
  const registers = [registry];
  if (opts.defaults) collectDefaultMetrics({ register: registry });
  if (opts.sentryDsn) {
    Sentry.init({
      dsn: opts.sentryDsn,
      environment: opts.environment,
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, databaseQueryData: false, queues: false, stackFrameVariables: false },
      beforeSend: scrubSentryEvent,
    });
  }
  return {
    registry,
    httpDuration: new Histogram({ name: 'kribb_http_request_seconds', help: 'API latency', labelNames: ['method', 'route', 'status'], buckets: [0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2.5, 10], registers }),
    jobs: new Counter({ name: 'kribb_jobs_total', help: 'Jobs by result', labelNames: ['queue', 'result'], registers }),
    deadLetters: new Counter({ name: 'kribb_dead_letters_total', help: 'Jobs that ran out of tries', labelNames: ['queue'], registers }),
    financeAlerts: new Counter({ name: 'kribb_finance_alerts_total', help: 'Money problems a person must look at', labelNames: ['reason'], registers }),
    providerCalls: new Counter({ name: 'kribb_provider_calls_total', help: 'Outbound provider calls', labelNames: ['provider', 'method', 'result'], registers }),
    outboxLag: new Gauge({ name: 'kribb_outbox_lag_seconds', help: 'Age of the oldest undispatched event', registers }),
    deniedActions: new Counter({ name: 'kribb_denied_actions_total', help: 'Denied money and staff actions', labelNames: ['action', 'code'], registers }),
    dealTransitions: new Counter({ name: 'kribb_deal_transitions_total', help: 'Deal state changes', labelNames: ['event', 'to'], registers }),
    auth: new Counter({ name: 'kribb_auth_events_total', help: 'Sign-in and account security events', labelNames: ['event'], registers }),
    verifications: new Counter({ name: 'kribb_verifications_total', help: 'Check results', labelNames: ['kind', 'status'], registers }),
    listingTransitions: new Counter({ name: 'kribb_listing_transitions_total', help: 'Listing state changes', labelNames: ['to', 'reason'], registers }),
    listingReports: new Counter({ name: 'kribb_listing_reports_total', help: 'Listings reported by renters', labelNames: ['reason'], registers }),
    listingReviewsOverdue: new Gauge({ name: 'kribb_listing_reviews_overdue', help: 'Listings waiting for review past their target', registers }),
    mandates: new Counter({ name: 'kribb_mandate_events_total', help: 'Mandate applications, offers and endings', labelNames: ['event'], registers }),
    bids: new Counter({ name: 'kribb_bid_events_total', help: 'Offers and counters by what happened to them', labelNames: ['event', 'side'], registers }),
    inspections: new Counter({ name: 'kribb_inspection_events_total', help: 'Inspections by what happened to them', labelNames: ['event'], registers }),
    maskedMessages: new Counter({ name: 'kribb_masked_messages_total', help: 'Chat messages with contact or bank details hidden', registers }),
    terms: new Counter({ name: 'kribb_terms_events_total', help: 'Terms versions by what happened to them', labelNames: ['event'], registers }),
    agreementsWaiting: new Gauge({ name: 'kribb_terms_agreements_waiting', help: 'Terms versions still without their agreement after 10 minutes', registers }),
    payments: new Counter({ name: 'kribb_payment_events_total', help: 'Payments by what happened to them', labelNames: ['event'], registers }),
    settlements: new Counter({ name: 'kribb_settlement_events_total', help: 'Move-in confirmations, releases, transfers, payouts, refunds and payout accounts', labelNames: ['event'], registers }),
    reconciliationOpen: new Gauge({ name: 'kribb_reconciliation_items_open', help: 'Differences with the partner that nobody has resolved', registers }),
    reconciledAt: new Gauge({ name: 'kribb_reconciliation_last_success_seconds', help: 'When the last reconciliation finished, as Unix time', registers }),
    cases: new Counter({ name: 'kribb_case_events_total', help: 'Cases by what happened to them', labelNames: ['event', 'kind'], registers }),
    casesOverdue: new Gauge({ name: 'kribb_cases_overdue', help: 'Undecided cases past their target', registers }),
    decisionsWaiting: new Gauge({ name: 'kribb_case_decisions_waiting', help: 'Decisions waiting for a person', labelNames: ['for'], registers }),
    media: new Counter({ name: 'kribb_media_total', help: 'Listing photos, videos and documents by result', labelNames: ['kind', 'result'], registers }),
    captureError: (error: unknown, tags: Record<string, string> = {}): void => { Sentry.captureException(error, { tags }); },
  };
};

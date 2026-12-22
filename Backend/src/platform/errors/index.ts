/** The error catalogue (13.1). `message` is shown to users, so it never carries data. */
export const ERROR_CATALOGUE = {
  VALIDATION_FAILED: [400, 'Some details need fixing.'],
  UNAUTHENTICATED: [401, 'Please sign in again.'],
  OTP_INVALID: [401, 'That code is not right.'],
  OTP_EXPIRED: [401, 'That code has expired. Ask for a new one.'],
  STEP_UP_REQUIRED: [401, 'Please confirm it is you to continue.'],
  PLAN_REQUIRED: [402, 'This feature needs a higher plan.'],
  ROLE_NOT_ALLOWED: [403, 'You can’t do this in your current role.'],
  NOT_A_PARTY: [403, 'You are not part of this deal or case.'],
  MANDATE_SCOPE: [403, 'This is outside what the landlord has allowed you to do.'],
  ONLY_LANDLORD_ACCEPTS: [403, 'Only the landlord can accept final terms.'],
  ACCOUNT_SUSPENDED: [403, 'Your account is suspended. Contact support.'],
  NOT_FOUND: [404, 'We couldn’t find that.'],
  VERSION_CONFLICT: [409, 'This changed since you last loaded it. Refresh and try again.'],
  STATE_CHANGED: [409, 'This has moved on. Refresh to see the latest.'],
  IDEMPOTENCY_CONFLICT: [409, 'This request was already used for something else.'],
  DEAL_ALREADY_OPEN: [409, 'You already have an open deal on this home.'],
  LISTING_HELD: [409, 'This home is being held for another renter.'],
  BID_NOT_ACTIVE: [409, 'This offer is no longer active.'],
  TERMS_CHANGED: [409, 'The terms changed. Review the latest version first.'],
  CASE_OPEN: [409, 'An open case is blocking this.'],
  OFFER_EXPIRED: [410, 'This offer has expired.'],
  MANDATE_OFFER_LAPSED: [410, 'This invitation has lapsed.'],
  OFFER_BELOW_FLOOR: [422, 'This offer is too far below the listed rent.'],
  SLOT_UNAVAILABLE: [422, 'That time is not available.'],
  LISTING_LIMIT_REACHED: [422, 'You have reached your plan’s live listing limit.'],
  PHOTOS_REQUIRED: [422, 'Add at least 5 photos.'],
  PAYOUT_ACCOUNT_REQUIRED: [422, 'Add a payout account first.'],
  NAME_MISMATCH: [422, 'The account name doesn’t match your verified name.'],
  MOVE_IN_NOT_DUE: [422, 'You can confirm from the move-in date.'],
  REVIEW_NOT_ALLOWED: [422, 'You can’t review this deal.'],
  NO_BOOST_CREDITS: [422, 'You don’t have enough boost credits.'],
  REVIEW_WINDOW_CLOSED: [422, 'The time to ask for a review has passed.'],
  SIGN_IN_PAUSED: [423, 'Too many tries. Please wait before trying again.'],
  UPGRADE_REQUIRED: [426, 'Please update the app to continue.'],
  RATE_LIMITED: [429, 'Too many requests. Please slow down.'],
  INTERNAL: [500, 'Something went wrong. Please try again.'],
  PROVIDER_ERROR: [502, 'A service we rely on had a problem. Please try again.'],
  PARTNER_UNAVAILABLE: [503, 'Our payment partner is unavailable right now.'],
  MAINTENANCE: [503, 'Kribb is under maintenance.'],
} as const satisfies Record<string, readonly [number, string]>;

export type ErrorCode = keyof typeof ERROR_CATALOGUE;
export const ERROR_CODES = Object.keys(ERROR_CATALOGUE) as ErrorCode[];

export class AppError extends Error {
  readonly httpStatus: number;
  constructor(
    readonly code: ErrorCode,
    httpStatus: number = ERROR_CATALOGUE[code][0],
    readonly details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(ERROR_CATALOGUE[code][1], options);
    this.name = 'AppError';
    this.httpStatus = httpStatus;
  }
}

/** Shorthand that takes the status from the catalogue. */
export const fail = (code: ErrorCode, details: Record<string, unknown> = {}, cause?: unknown): AppError =>
  new AppError(code, ERROR_CATALOGUE[code][0], details, { cause });

export const invalidField = (field: string, problem: string): AppError =>
  fail('VALIDATION_FAILED', { fields: { [field]: problem } });

export interface ErrorBody { error: { code: ErrorCode; message: string; details: Record<string, unknown>; request_id: string } }

export const errorBody = (e: AppError, requestId: string): ErrorBody => ({
  error: { code: e.code, message: e.message, details: e.details, request_id: requestId },
});

const pgError = (e: unknown): { code: unknown; constraint: unknown } | null => {
  for (let cur = e; cur instanceof Error; cur = cur.cause) if ('code' in cur && 'constraint' in cur) return cur;
  return null;
};
/** True when `e` (or its cause) is a Postgres unique violation of the named index. */
export const isUniqueViolation = (e: unknown, constraint: string): boolean => {
  const pg = pgError(e);
  return pg?.code === '23505' && pg.constraint === constraint;
};

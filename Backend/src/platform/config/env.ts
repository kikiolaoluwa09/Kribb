import { z } from 'zod';

const optional = z.string().trim().transform((s) => s || undefined).optional();
const key32 = z.string().refine((s) => Buffer.from(s, 'base64').length >= 32, 'must be at least 32 bytes, base64').transform((s) => Buffer.from(s, 'base64'));

const seed32 = z.string().refine((s) => Buffer.from(s, 'base64').length === 32, 'must be exactly 32 bytes, base64').transform((s) => Buffer.from(s, 'base64'));

const schema = z.object({
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  APP_VERSION: z.string().default('dev'),
  PORT: z.coerce.number().int().default(3000),
  METRICS_PORT: z.coerce.number().int().default(9464),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  DATABASE_URL: z.url(),
  DATABASE_REPLICA_URL: optional,
  DATABASE_POOL_SIZE: z.coerce.number().int().positive().default(20),
  REDIS_URL: z.url(),
  REDIS_PREFIX: z.string().default('kribb'),
  AWS_REGION: z.string().default('af-south-1'),
  PHONE_ENCRYPTION_KEY_ID: optional,
  LOCAL_MASTER_KEY: optional,
  LOOKUP_HMAC_KEY: key32,
  /** Ed25519 seeds. The previous one is still accepted, so a rotation signs nobody out. */
  AUTH_SIGNING_KEY: seed32.optional(),
  AUTH_PREVIOUS_SIGNING_KEY: seed32.optional(),
  /** Where the app's web links open, and the public media host. */
  PUBLIC_WEB_URL: z.url().optional(),
  PUBLIC_MEDIA_URL: z.url().optional(),
  CONSOLE_URL: z.url().optional(),
  SMS_API_KEY: optional,
  SMS_BASE_URL: z.url().optional(),
  SMS_SENDER_ID: optional,
  SMS_WEBHOOK_SECRET: optional,
  IDENTITY_PARTNER_ID: optional,
  IDENTITY_API_KEY: optional,
  IDENTITY_BASE_URL: z.url().optional(),
  IDENTITY_CALLBACK_URL: z.url().optional(),
  MAPS_API_KEY: optional,
  /** Default to the provider's own addresses. Tests point them at a local server. */
  MAPS_GEOCODE_URL: z.url().optional(),
  MAPS_PLACES_URL: z.url().optional(),
  VIDEO_TOKEN_ID: optional,
  VIDEO_TOKEN_SECRET: optional,
  VIDEO_WEBHOOK_SECRET: optional,
  VIDEO_BASE_URL: z.url().optional(),
  STORAGE_PUBLIC_BUCKET: optional,
  STORAGE_PRIVATE_BUCKET: optional,
  STORAGE_ENDPOINT: optional,
  PAYMENT_PARTNER_MODE: z.enum(['fake', 'sandbox', 'live']).default('fake'),
  PAYMENT_API_KEY: optional,
  PAYMENT_WEBHOOK_SECRET: optional,
  /** Only for tests. The adapter knows the partner's own hosts. */
  PAYMENT_BASE_URL: z.url().optional(),
  /** Kribb's own account at the partner, so its fees sit apart from customers' money there too (R2). */
  KRIBB_REVENUE_ACCOUNT_ID: optional,
  CLAMAV_HOST: optional,
  CLAMAV_PORT: z.coerce.number().int().default(3310),
  SENTRY_DSN: optional,
}).superRefine((e, ctx) => {
  const need = (key: string, message: string) => ctx.addIssue({ code: 'custom', path: [key], message });
  const together = (...keys: (keyof typeof e)[]) => { if (keys.some((k) => e[k])) for (const k of keys) if (!e[k]) need(k, `needed with ${keys.filter((x) => e[x]).join(', ')}`); };
  together('SMS_API_KEY', 'SMS_BASE_URL', 'SMS_SENDER_ID', 'SMS_WEBHOOK_SECRET');
  together('IDENTITY_PARTNER_ID', 'IDENTITY_API_KEY', 'IDENTITY_BASE_URL', 'IDENTITY_CALLBACK_URL');
  together('VIDEO_TOKEN_ID', 'VIDEO_TOKEN_SECRET', 'VIDEO_WEBHOOK_SECRET');
  if (e.PAYMENT_PARTNER_MODE !== 'fake') for (const k of ['PAYMENT_API_KEY', 'PAYMENT_WEBHOOK_SECRET', 'KRIBB_REVENUE_ACCOUNT_ID'] as const) if (!e[k]) need(k, 'needed for a real payment partner');
  if (e.PAYMENT_BASE_URL && e.APP_ENV !== 'test') need('PAYMENT_BASE_URL', 'only for tests');
  if ((e.APP_ENV === 'production' || e.APP_ENV === 'staging') && !e.AUTH_SIGNING_KEY) need('AUTH_SIGNING_KEY', 'required outside development');
  if (e.APP_ENV === 'production') {
    if (e.LOCAL_MASTER_KEY) need('LOCAL_MASTER_KEY', 'not allowed in production; use KMS');
    if (e.PAYMENT_PARTNER_MODE === 'fake') need('PAYMENT_PARTNER_MODE', 'the fake partner is not allowed in production');
    for (const k of ['PHONE_ENCRYPTION_KEY_ID', 'STORAGE_PUBLIC_BUCKET', 'STORAGE_PRIVATE_BUCKET', 'CLAMAV_HOST', 'PUBLIC_WEB_URL', 'PUBLIC_MEDIA_URL', 'CONSOLE_URL', 'SMS_API_KEY', 'IDENTITY_API_KEY', 'MAPS_API_KEY', 'VIDEO_TOKEN_ID'] as const) if (!e[k]) need(k, 'required in production');
  } else if (!e.PHONE_ENCRYPTION_KEY_ID && !e.LOCAL_MASTER_KEY) need('LOCAL_MASTER_KEY', 'set this or PHONE_ENCRYPTION_KEY_ID');
});
export type Env = z.infer<typeof schema>;

/** Reports which variables are wrong, never their values. */
export const loadEnv = (source: NodeJS.ProcessEnv): Env => {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const r = schema.safeParse(cleaned);
  if (!r.success) throw new Error(`Bad environment: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return r.data;
};

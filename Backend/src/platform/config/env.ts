import { z } from 'zod';

const optional = z.string().trim().transform((s) => s || undefined).optional();
const key32 = z.string().refine((s) => Buffer.from(s, 'base64').length >= 32, 'must be at least 32 bytes, base64').transform((s) => Buffer.from(s, 'base64'));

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
  STORAGE_PUBLIC_BUCKET: optional,
  STORAGE_PRIVATE_BUCKET: optional,
  STORAGE_ENDPOINT: optional,
  PAYMENT_PARTNER_MODE: z.enum(['fake', 'sandbox', 'live']).default('fake'),
  CLAMAV_HOST: optional,
  CLAMAV_PORT: z.coerce.number().int().default(3310),
  SENTRY_DSN: optional,
}).superRefine((e, ctx) => {
  const need = (key: string, message: string) => ctx.addIssue({ code: 'custom', path: [key], message });
  if (e.APP_ENV === 'production') {
    if (e.LOCAL_MASTER_KEY) need('LOCAL_MASTER_KEY', 'not allowed in production; use KMS');
    if (e.PAYMENT_PARTNER_MODE === 'fake') need('PAYMENT_PARTNER_MODE', 'the fake partner is not allowed in production');
    for (const k of ['PHONE_ENCRYPTION_KEY_ID', 'STORAGE_PUBLIC_BUCKET', 'STORAGE_PRIVATE_BUCKET', 'CLAMAV_HOST'] as const) if (!e[k]) need(k, 'required in production');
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

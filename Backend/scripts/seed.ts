import { loadEnv } from '../src/platform/config/env.js';
import { createCrypto, localKeyWrapper } from '../src/platform/crypto/index.js';
import { createDb } from '../src/platform/db/index.js';
import { seedDemo, seedReference } from '../src/platform/db/seed.js';
import { systemClock } from '../src/platform/time/index.js';

const env = loadEnv(process.env);
const db = createDb({ url: env.DATABASE_URL });
try {
  await seedReference(db);
  if (process.argv.includes('--demo')) {
    if (env.APP_ENV === 'production' || env.APP_ENV === 'staging' || !env.LOCAL_MASTER_KEY) throw new Error('demo people are for local development only');
    await seedDemo({ db, clock: systemClock, crypto: createCrypto(localKeyWrapper(Buffer.from(env.LOCAL_MASTER_KEY, 'base64'), env.PHONE_ENCRYPTION_KEY_ID ?? 'local'), env.LOOKUP_HMAC_KEY) });
  }
  console.log('seeded');
} finally {
  await db.close();
}

import type {
  EmailProvider, IdentityProvider, MalwareScanner, MapsProvider, PaymentPartner, PushProvider, SmsProvider, VideoProvider, VoiceProxy,
} from '../contracts/adapters.js';
import type { ObjectStorage } from '../contracts/adapters.js';
import type { Env } from '../platform/config/env.js';
import type { Telemetry } from '../platform/telemetry/index.js';
import type { Clock } from '../platform/time/index.js';
import { FakeEmail } from './email/fake.js';
import { guardAdapter, type Breaker } from './guard.js';
import { FakeIdentity } from './identity/fake.js';
import { createSmileId } from './identity/smile-id.js';
import { FakeMaps } from './maps/fake.js';
import { createGoogleMaps } from './maps/google.js';
import { createBachs } from './payment-partner/bachs.js';
import { FakePaymentPartner } from './payment-partner/fake.js';
import { FakePush } from './push/fake.js';
import { createClamAv } from './scanner/clamav.js';
import { FakeScanner } from './scanner/fake.js';
import { FakeSms } from './sms/fake.js';
import { createTermii } from './sms/termii.js';
import { FakeVideo } from './video/fake.js';
import { createMux } from './video/mux.js';
import { FakeVoice } from './voice/fake.js';

export interface Adapters {
  payment: PaymentPartner; sms: SmsProvider; identity: IdentityProvider; voice: VoiceProxy; push: PushProvider;
  email: EmailProvider; maps: MapsProvider; video: VideoProvider; scanner: MalwareScanner;
}
export type AdapterName = keyof Adapters;

/** Methods that only read at the provider. Everything else is a write and is never resent after a timeout. */
const READS: Partial<Record<AdapterName, readonly string[]>> = {
  payment: ['resolveAccountName', 'getCollection', 'findCollection', 'findTransfer', 'findPayout', 'findRefund', 'getPayout', 'getRefund', 'getBalance', 'listTransactions', 'automaticPayoutsOff'],
  push: ['receipts'], maps: ['geocode', 'nearby'], scanner: ['scan'], identity: ['getResult'],
  video: ['remove'], // deleting twice is harmless
};

export interface AdapterRegistry {
  adapters: Adapters;
  breaker(name: AdapterName): Breaker;
  /** Which adapters are still fakes. Production refuses to start while any are. */
  fakes(): AdapterName[];
}

/** The module that owns a provider passes its real adapter in `real`. Everything goes through the guard, fakes included. */
export const createAdapters = (d: { env: Env; clock: Clock; storage: ObjectStorage; telemetry: Telemetry; real?: Partial<Adapters>; fakes?: Partial<Adapters> }): AdapterRegistry => {
  const real: Partial<Adapters> = {
    ...(d.env.CLAMAV_HOST ? { scanner: createClamAv({ host: d.env.CLAMAV_HOST, port: d.env.CLAMAV_PORT, storage: d.storage }) } : {}),
    ...(d.env.SMS_API_KEY ? { sms: createTermii({ apiKey: d.env.SMS_API_KEY, baseUrl: d.env.SMS_BASE_URL!, senderId: d.env.SMS_SENDER_ID!, webhookSecret: d.env.SMS_WEBHOOK_SECRET!, clock: d.clock }) } : {}),
    ...(d.env.IDENTITY_API_KEY ? { identity: createSmileId({ apiKey: d.env.IDENTITY_API_KEY, partnerId: d.env.IDENTITY_PARTNER_ID!, baseUrl: d.env.IDENTITY_BASE_URL!, callbackUrl: d.env.IDENTITY_CALLBACK_URL!, clock: d.clock }) } : {}),
    ...(d.env.MAPS_API_KEY ? { maps: createGoogleMaps({ apiKey: d.env.MAPS_API_KEY, geocodeUrl: d.env.MAPS_GEOCODE_URL, placesUrl: d.env.MAPS_PLACES_URL }) } : {}),
    ...(d.env.VIDEO_TOKEN_ID ? { video: createMux({ tokenId: d.env.VIDEO_TOKEN_ID, tokenSecret: d.env.VIDEO_TOKEN_SECRET!, webhookSecret: d.env.VIDEO_WEBHOOK_SECRET!, baseUrl: d.env.VIDEO_BASE_URL, clock: d.clock }) } : {}),
    ...(d.env.PAYMENT_PARTNER_MODE !== 'fake' ? { payment: createBachs({ mode: d.env.PAYMENT_PARTNER_MODE, apiKey: d.env.PAYMENT_API_KEY!, webhookSecret: d.env.PAYMENT_WEBHOOK_SECRET!, baseUrl: d.env.PAYMENT_BASE_URL, clock: d.clock }) } : {}),
    ...d.real,
  };
  const base: Adapters = {
    payment: new FakePaymentPartner({ clock: d.clock }), sms: new FakeSms(d.clock), identity: new FakeIdentity(d.clock),
    voice: new FakeVoice(d.clock), push: new FakePush(), email: new FakeEmail(), maps: new FakeMaps(), video: new FakeVideo(d.clock),
    scanner: new FakeScanner(d.storage), ...d.fakes, ...real,
  };
  const names = Object.keys(base) as AdapterName[];
  const breakers = new Map<AdapterName, Breaker>();
  const wrap = <K extends AdapterName>(name: K): Adapters[K] => {
    const g = guardAdapter(base[name], { provider: name, reads: READS[name] ?? [], telemetry: d.telemetry });
    breakers.set(name, g.breaker);
    return g.adapter;
  };
  return {
    adapters: Object.fromEntries(names.map((n) => [n, wrap(n)])) as unknown as Adapters,
    breaker: (name) => breakers.get(name)!,
    fakes: () => names.filter((n) => !real[n]),
  };
};

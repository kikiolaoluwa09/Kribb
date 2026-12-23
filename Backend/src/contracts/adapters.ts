import type { Kobo, Uuid } from './index.js';
export interface PaymentPartner {                                  // spec 10.2, plus the read methods polling needs
  createCollection(i: { reference: string; amount: Kobo; method: 'bank_transfer' | 'card'; payerName: string; expiresAt: Date; idempotencyKey: string }): Promise<Collection>;
  release(i: { dealRef: string; transfers: { recipientAccountId: string; amount: Kobo }[]; idempotencyKey: string }): Promise<Transfer[]>;
  payout(i: { recipientAccountId: string; amount: Kobo; idempotencyKey: string }): Promise<PartnerPayout>;
  refund(i: { paymentRef: string; amount: Kobo; idempotencyKey: string }): Promise<PartnerRefund>;
  createRecipient(i: { userId: Uuid; bankCode: string; accountNumber: string }): Promise<Recipient>;
  resolveAccountName(bankCode: string, accountNumber: string): Promise<string>;
  verifyWebhook(rawBody: Buffer, headers: Headers): ParsedEvent;   // throws on bad signature or stale timestamp
  getCollection(ref: string): Promise<Collection>;                 // added: payments.poll_stuck
  findTransfer(idempotencyKey: string): Promise<Transfer | null>;  // added: look before re-sending after a timeout
  getBalance(): Promise<{ available: number }>;                    // added: G-15 and negative-balance check (10.5)
  listTransactions(day: string): Promise<PartnerTransaction[]>;    // added: reconciliation
}
export interface Collection { ref: string; status: 'awaiting_transfer' | 'processing' | 'confirmed' | 'failed' | 'returned' | 'expired'; amountReceived: Kobo | null; payerName: string | null; payerNameMatch: boolean | null; virtualAccount?: { bank: string; number: string; name: string }; checkoutUrl?: string; failureReason?: string }
export interface Transfer { ref: string; recipientAccountId: string; amount: Kobo; status: 'created' | 'failed'; failureReason?: string }
export interface PartnerPayout { ref: string; status: 'processing' | 'paid' | 'failed' | 'returned'; failureReason?: string }
export interface PartnerRefund { ref: string; status: 'pending' | 'succeeded' | 'failed' }
export interface Recipient { accountId: string; last4: string; accountName: string }
export interface ParsedEvent { eventId: string; type: string; signedAt: Date; data: unknown }
export interface PartnerTransaction { ref: string; kind: 'collection' | 'transfer' | 'payout' | 'refund' | 'fee'; amount: number; at: Date }

export interface SmsProvider { send(i: { to: string; body: string; idempotencyKey: string }): Promise<{ ref: string }>; sendVoiceOtp(i: { to: string; code: string; idempotencyKey: string }): Promise<{ ref: string }>; verifyWebhook(raw: Buffer, h: Headers): ParsedEvent }        // Termii
export interface IdentityProvider { startSession(i: { userId: Uuid; idType: 'nin' | 'passport'; firstName: string; lastName: string }): Promise<{ ref: string; sessionToken: string }>; startSelfieMatch(i: { userId: Uuid; originalRef: string }): Promise<{ ref: string; sessionToken: string }>; verifyWebhook(raw: Buffer, h: Headers): ParsedEvent;
  /** Added by 01. The decision is always read from here: a callback only says that there may be one. */
  getResult(ref: string): Promise<IdentityResult> }  // Smile ID or Dojah
export type IdentityFailure = 'blurry_photo' | 'name_mismatch' | 'selfie_mismatch' | 'not_accepted';
/** `legalName` is compared with the profile and dropped. It is never stored. */
export interface IdentityResult { status: 'pending' | 'approved' | 'failed'; reason: IdentityFailure | null; method: 'nin' | 'passport' | null; legalName: string | null; expiresOn: string | null }
export interface VoiceProxy { connect(i: { from: string; to: string; idempotencyKey: string }): Promise<{ ref: string }>; verifyWebhook(raw: Buffer, h: Headers): ParsedEvent }  // Africa's Talking
export interface PushProvider { send(m: { token: string; title: string; body: string; data: Record<string, string> }[]): Promise<{ token: string; ticket: string | null; error?: 'invalid_token' | 'other' }[]>; receipts(tickets: string[]): Promise<Record<string, 'ok' | 'invalid_token' | 'error'>> }  // Expo Push
export interface EmailProvider { send(i: { to: string; template: string; data: Record<string, unknown>; attachments?: { name: string; key: string }[]; idempotencyKey: string }): Promise<{ ref: string }> }  // SES
export interface MapsProvider { geocode(address: string): Promise<{ lat: number; lng: number } | null>; nearby(p: { lat: number; lng: number }): Promise<{ name: string; kind: string; distanceM: number }[]> }  // Google Maps
export interface VideoProvider { directUpload(i: { mediaId: Uuid }): Promise<{ uploadUrl: string; ref: string }>; verifyWebhook(raw: Buffer, h: Headers): ParsedEvent }
/** Added by 02. What a video event's `data` holds, whoever the provider is. `playbackUrl` is set when the type is `video.ready`. */
export interface VideoEvent { mediaId: Uuid | null; assetRef: string | null; durationS: number | null; playbackUrl: string | null }
export interface VideoProvider {
  /** Added by 02: a video that is too long, or that the owner deleted. */
  remove(assetRef: string): Promise<void>;
}
export interface MalwareScanner { scan(key: string): Promise<'clean' | 'infected'> }  // ClamAV
export interface ObjectStorage { presignPut(i: { bucket: 'public' | 'private'; key: string; contentType: string; size: number; ttlSeconds: number }): Promise<string>; presignGet(i: { bucket: 'private'; key: string; ttlSeconds: number }): Promise<string>; read(key: string): Promise<Buffer>; write(i: { bucket: 'public' | 'private'; key: string; body: Buffer; contentType: string }): Promise<void>; remove(key: string): Promise<void> }

/** Added by 05. Everything is found again by its key or reference, so nothing is ever sent twice after a timeout. */
export interface PaymentPartner {
  findCollection(idempotencyKey: string): Promise<Collection | null>;
  findPayout(idempotencyKey: string): Promise<PartnerPayout | null>;
  findRefund(idempotencyKey: string): Promise<PartnerRefund | null>;
  getPayout(ref: string): Promise<PartnerPayout>;
  getRefund(ref: string): Promise<PartnerRefund>;
  /** Moves money from a recipient back to Kribb's partner balance, never more than the recipient's balance there. Never touches their bank. findTransfer() finds it too. */
  takeBack(i: { recipientAccountId: string; amount: Kobo; idempotencyKey: string }): Promise<Transfer>;
  /** True when the partner pays nobody out by itself. */
  automaticPayoutsOff(): Promise<boolean>;
}
export interface Collection {
  /** What createCollection() was given: our payment's ID. */
  reference?: string;
}
/** Why a bank turned a payment or payout down, whoever the partner is. */
export type BankReason = 'account_closed' | 'account_invalid' | 'name_mismatch' | 'insufficient_funds' | 'declined' | 'bank_unavailable' | 'other';

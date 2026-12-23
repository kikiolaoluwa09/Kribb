import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** RFC 6238 with the settings every authenticator app supports: SHA-1, six digits, 30 seconds. */
const STEP_SECONDS = 30;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const newTotpSecret = (): string => base32(randomBytes(20));
export const totpUri = (secret: string, account: string): string => `otpauth://totp/${encodeURIComponent(`Kribb:${account}`)}?secret=${secret}&issuer=Kribb&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
export const stepAt = (at: Date): number => Math.floor(at.getTime() / 1000 / STEP_SECONDS);

export const totpCode = (secret: string, step: number): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const at = mac[mac.length - 1]! & 0xf;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
};
/** The step the code belongs to, or null. One step either side allows for a clock that is slightly off. */
export const matchTotp = (secret: string, code: string, at: Date): number | null => {
  const now = stepAt(at);
  const given = Buffer.from(code.padEnd(6).slice(0, 6));
  return [now, now - 1, now + 1].find((step) => timingSafeEqual(Buffer.from(totpCode(secret, step)), given)) ?? null;
};

function base32(bytes: Buffer): string {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{1,5}/g) ?? []).map((g) => ALPHABET[parseInt(g.padEnd(5, '0'), 2)]).join('');
}
function fromBase32(text: string): Buffer {
  const bits = [...text].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

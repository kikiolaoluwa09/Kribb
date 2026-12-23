import { randomBytes } from 'node:crypto';
import { redact } from '../../platform/audit/index.js';
import { sha256 } from '../../platform/crypto/index.js';

/** Contact details in free text would get round R10. */
export const noContact = (t: string): boolean => redact(t) === t && !/@\w+\.|https?:|www\.|\bwa\.me\b/i.test(t);
export const NO_CONTACT = 'no phone numbers, emails or links';

const UNIT_WORD = /^(no|number|flat|apartment|apt|unit|block|blk|house|plot|suite|room|floor)$/i;
/**
 * The street and estate words of an address, for search. Numbers and unit names are dropped, so nobody can find a home's door
 * by searching for "1 Admiralty Way", "2 Admiralty Way" and so on (G-67).
 */
export const streetWords = (address: string): string => {
  const words = address.split(/[\s,.;:#/()-]+/).filter(Boolean);
  return words.filter((w, i) => !/\d/.test(w) && w.length > 1 && !UNIT_WORD.test(w) && !(w.length <= 2 && UNIT_WORD.test(words[i - 1] ?? ''))).join(' ');
};
/** The same address typed differently still counts as the same. */
export const addressHash = (address: string, areaId: string): Buffer => sha256(`${areaId}:${address.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`);

const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
/** 16 characters, about 79 bits. Never built from the title. */
export const newSlug = (): string => {
  let out = '';
  while (out.length < 16) for (const b of randomBytes(24)) if (b < 248 && out.length < 16) out += ALPHABET[b % 31]!;
  return out;
};

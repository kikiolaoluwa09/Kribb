/**
 * R10, 12.3: hides phone numbers and bank account numbers typed into free text. It reads digits however they are spread out:
 * spaced, dotted, bracketed, as emoji, in another script, or spelled out. Prices, dates and times are left alone.
 */
const WORDS: Record<string, string> = { zero: '0', oh: '0', nought: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
const WORD = Object.keys(WORDS).join('|');
/** One digit, or a word for one or more. A letter O counts as a zero only next to a digit. */
const TOKEN = `(?:(?:double|triple)[^\\p{L}\\p{N}]{0,3}(?:${WORD}|\\p{Nd})|${WORD}|\\p{Nd}|(?<=\\p{Nd}[^\\p{L}\\p{N}]{0,3})o(?![\\p{L}])|o(?=[^\\p{L}\\p{N}]{0,3}\\p{Nd}))`;
const RUN = new RegExp(`\\+?${TOKEN}(?:[^\\p{L}\\p{N}]{0,5}${TOKEN}){6,}`, 'giu');
const ONE = new RegExp(TOKEN, 'giu');
/** Things people need to say when they discuss a rent and a date. */
const HARMLESS = /(?<![\p{Nd},.])[1-9]\d{0,2}(?:,\d{3}){1,2}(?:\.\d{2})?(?![\p{Nd},])|(?<!\p{Nd})\d{4}-\d{2}-\d{2}(?!\p{Nd})|(?<!\p{Nd})\d{1,2}\/\d{1,2}\/\d{4}(?!\p{Nd})|(?<!\p{Nd})\d{1,2}:\d{2}(?!\p{Nd})/gu;

const digitOf = (c: string): string => {
  const code = c.codePointAt(0)!;
  if (code < 128) return c;
  // Every script's digits sit together in order, from its zero.
  let zero = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1)) && code - zero < 9) zero--;
  return String((code - zero) % 10);
};
const digitsOf = (token: string): string => {
  const t = token.toLowerCase();
  const many = /^(double|triple)[^\p{L}\p{N}]*(.+)$/u.exec(t);
  if (many) return digitsOf(many[2]!).repeat(many[1] === 'double' ? 2 : 3);
  return t === 'o' ? '0' : (WORDS[t] ?? digitOf(t));
};
/** Ten digits is a bank account, eleven a phone. Anything shorter is left as it is. */
const hide = (run: string): string | null => {
  const digits = [...run.matchAll(ONE)].map((m) => digitsOf(m[0])).join('').replace(/^(?:00)?234(?=0?[789])0?/, '0');
  if (digits.length < 10) return null;
  return /^0[789][01]\d{8}$/.test(digits) ? `${digits.slice(0, 2)}•• ••• ••${digits.slice(-2)}` : `••••••••${digits.slice(-2)}`;
};

export const maskContacts = (input: string): { text: string; masked: boolean } => {
  const source = input.normalize('NFKC');
  let masked = false;
  const cover = (part: string) => part.replace(RUN, (run) => {
    const hidden = hide(run);
    masked ||= hidden !== null;
    return hidden ?? run;
  });
  let out = '';
  let from = 0;
  for (const m of source.matchAll(HARMLESS)) {
    out += cover(source.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  out += cover(source.slice(from));
  return masked ? { text: out, masked } : { text: input, masked };
};
/** For a pitch, a note or a reason, which nobody needs the original of. */
export const withoutContacts = (input: string | null | undefined): string | null => (input ? maskContacts(input).text : null);

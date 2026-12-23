/** "Okafor, CHIDI  Emeka" → chidi, emeka, okafor */
const words = (name: string): string[] =>
  name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’`.]/g, '').split(/[^a-z0-9]+/).filter(Boolean).sort();

/**
 * Whether two names are the same person's: case, order and punctuation don't count, and either may have middle names the other lacks.
 * At least two words must match, so one shared surname isn't enough.
 */
export const namesMatch = (a: string, b: string): boolean => {
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length) as [string[], string[]];
  const left = [...long];
  return short.length >= 2 && short.every((w) => { const at = left.indexOf(w); if (at < 0) return false; left.splice(at, 1); return true; });
};

import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('what the code may not do', () => {
  const files = globSync('src/modules/payments/**/*.ts').map((f) => ({ f, text: readFileSync(f, 'utf8') }));
  it('[R3][R4][AT No timer release] nothing that runs on a timer can reach the release', () => {
    const importsOf = (name: string): string[] => [...files.find((x) => x.f.endsWith(`payments/${name}.ts`))!.text.matchAll(/^import (?!type).*from '\.\/([\w-]+)\.js'/gm)].map((x) => x[1]!);
    const reach = (name: string, seen = new Set<string>()): Set<string> => { if (!seen.has(name)) { seen.add(name); importsOf(name).forEach((n) => reach(n, seen)); } return seen; };
    for (const job of ['jobs', 'move-in-due', 'collections', 'transfers', 'payouts', 'refunds', 'reconciliation', 'cancellations']) {
      expect(reach(job), job).not.toContain('release');
      expect(files.find((x) => x.f.endsWith(`payments/${job}.ts`))!.text, job).not.toMatch(/evaluateRelease\(|ReleaseService/);
    }
  });
  it('[R5] only the ledger writes journals and entries', () => {
    const writers = files.filter(({ text }) => /insert\((?:j|e|schema\.(?:journals|ledgerEntries)|journals|ledgerEntries)\)/.test(text)).map((x) => x.f.split('/').at(-1));
    expect(writers).toEqual(['ledger.ts']);
  });
});

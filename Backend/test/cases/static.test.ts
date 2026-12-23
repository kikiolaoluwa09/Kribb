import { globSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const files = globSync('src/modules/cases/**/*.ts').map((f) => ({ f, text: readFileSync(f, 'utf8') }));
it('[R3][R4][AT No timer release] the deadline job can’t reach a decision or the money', () => {
  const importsOf = (name: string): string[] => [...files.find((x) => x.f.endsWith(`cases/${name}.ts`))!.text.matchAll(/^import .*from '\.\/([\w-]+)\.js'/gm)].map((x) => x[1]!);
  const reach = (name: string, seen = new Set<string>()): Set<string> => { if (!seen.has(name)) { seen.add(name); importsOf(name).forEach((n) => reach(n, seen)); } return seen; };
  expect([...reach('deadlines')].sort()).toEqual(['case-clock', 'deadlines', 'store']);
  expect(files.filter((x) => /settlement|requestRefund|evaluateRelease|caseDecisions\)\.values|insert\(d\)/.test(x.text)).map((x) => x.f.split('/').at(-1))).toEqual(['decisions.ts']);
});

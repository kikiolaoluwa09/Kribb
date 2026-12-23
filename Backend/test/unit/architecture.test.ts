import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

const files = globSync('src/**/*.ts').map((path) => ({ path, text: readFileSync(path, 'utf8') }));
const withoutComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

describe('architecture', () => {
  it('only transition-deal.ts writes a deal’s status', () => {
    const writers = files.filter((f) => /(insert|update)\(\s*(schema\.)?deals\s*\)|(INSERT INTO|UPDATE)\s+core\.deals/i.test(f.text)).map((f) => f.path);
    expect(writers).toEqual(['src/domain/deal/transition-deal.ts']);
  });
  it('no provider name appears outside its adapter', () => {
    // The custody wording is seeded config text that users read (Q1a), so it names the partner.
    const names = /bachs|termii|smile ?id|dojah|africa'?s ?talking|\bexpo\b|amazon ses|google maps|clamav/i;
    const found = files.filter((f) => !f.path.startsWith('src/adapters/') && f.path !== 'src/platform/config/seed.ts')
      .flatMap((f) => withoutComments(f.text).split('\n').filter((l) => names.test(l.replace(/CLAMAV_(HOST|PORT)/g, ''))).map((l) => `${f.path}: ${l.trim()}`));
    expect(found).toEqual([]);
  });
  it('the only TODOs are the three open questions', () => {
    const found = files.filter((f) => /\b(TODO|FIXME|XXX)\b/.test(f.text)).map((f) => f.path).sort();
    expect(found).toEqual(['src/modules/cases/decisions.ts', 'src/open-policies/custody.ts', 'src/open-policies/fee-vat.ts', 'src/open-policies/post-payout-recovery.ts']);
  });
  it('one module can’t import another', async () => {
    const { default: kribb } = (await import(new URL('../../scripts/eslint/rules.js', import.meta.url).href)) as { default: { rules: never } };
    const run = (code: string) => new Linter({ cwd: process.cwd() }).verify(code, [{ files: ['**/*.ts'], plugins: { kribb: { rules: kribb.rules } }, rules: { 'kribb/module-boundaries': 'error' } }], { filename: path.resolve('src/modules/bids/service.ts') }).map((m) => m.ruleId);
    expect(run("import { a } from '../listings/repo.js';")).toEqual(['kribb/module-boundaries']);
    expect(run("import { a } from './repo.js'; import { b } from '../../contracts/index.js';")).toEqual([]);
  });
  it('no secret file is tracked', () => {
    const tracked = execFileSync('git', ['ls-files', '.'], { encoding: 'utf8' }).split('\n');
    expect(tracked.filter((f) => (/(^|\/)\.env/.test(f) && !f.endsWith('.env.example')) || f.startsWith('docs/spec/'))).toEqual([]);
  });
});

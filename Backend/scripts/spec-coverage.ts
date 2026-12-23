/** Lists the spec IDs that test titles claim, and the ones docs/spec-ids.json expects but nobody tests. Fails if any is missing. */
import { globSync, readFileSync } from 'node:fs';
import { ERROR_CODES } from '../src/platform/errors/index.js';

const TAG = /\[((?:E|R|T)\d+|FR-\d+(?:\.\d+)*|AT [^\]]+|ERR [A-Z_]+)\]/g;
const expected = JSON.parse(readFileSync('docs/spec-ids.json', 'utf8')) as { later: Record<string, string> };
/** One list per prompt. */
const listed = Object.entries<unknown>(expected).flatMap(([name, ids]) => (name === 'later' ? [] : (ids as string[])));
const covered = new Map<string, Set<string>>();
for (const file of globSync('test/**/*.test.ts')) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trimStart().startsWith('//')) continue;
    for (const [, id] of line.matchAll(TAG)) covered.set(id!, (covered.get(id!) ?? new Set()).add(file));
  }
}
const sort = (ids: Iterable<string>) => [...ids].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
const wanted = [...new Set(listed), ...ERROR_CODES.map((c) => `ERR ${c}`)];
const missing = wanted.filter((id) => !covered.has(id));

console.log(`Covered (${covered.size})`);
for (const id of sort(covered.keys())) console.log(`  ${id.padEnd(28)} ${[...covered.get(id)!].map((f) => f.replace('test/', '')).join(', ')}`);
const later = sort(Object.keys(expected.later)).filter((id) => !covered.has(id));
console.log(`\nLeft to later prompts (${later.length})`);
for (const id of later) console.log(`  ${id.padEnd(28)} ${expected.later[id]}`);
console.log(`\nMissing (${missing.length})`);
for (const id of sort(missing)) console.log(`  ${id}`);
if (missing.length > 0) process.exitCode = 1;

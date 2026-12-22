import tseslint from 'typescript-eslint';
import kribb from './scripts/eslint/rules.js';

const cast = { selector: 'TSAsExpression > TSTypeReference[typeName.name=/^(Kobo|Bps)$/]', message: 'Make money with kobo() or bps() so it is checked.' };
const bareDate = { selector: 'NewExpression[callee.name="Date"][arguments.length=0]', message: 'Take the time from the injected Clock.' };

export default tseslint.config(
  { ignores: ['dist', 'coverage', 'node_modules', 'drizzle', 'api-client', 'scripts/eslint', '*.config.*'] },
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: { parserOptions: { project: './tsconfig.json', tsconfigRootDir: import.meta.dirname } },
    plugins: { kribb },
    rules: {
      'kribb/no-raw-money-math': 'error',
      'kribb/module-boundaries': 'error',
      'no-restricted-syntax': ['error', cast, bareDate],
      'no-restricted-properties': ['error', { object: 'Date', property: 'now', message: 'Take the time from the injected Clock.' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/require-await': 'off', // ports and adapters are async by contract, even when a stand-in isn't
    },
  },
  { files: ['src/platform/money/index.ts'], rules: { 'kribb/no-raw-money-math': 'off', 'no-restricted-syntax': ['error', bareDate] } },
  { files: ['src/platform/db/schema.ts'], rules: { 'no-restricted-syntax': 'off' } },
  { files: ['src/platform/time/index.ts'], rules: { 'no-restricted-syntax': ['error', cast] } },
  {
    files: ['test/**'],
    rules: { '@typescript-eslint/no-unsafe-assignment': 'off', '@typescript-eslint/no-unsafe-member-access': 'off', '@typescript-eslint/no-unsafe-argument': 'off', '@typescript-eslint/unbound-method': 'off' },
  },
);

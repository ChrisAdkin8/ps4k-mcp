// Lint rules on top of the strict type check. The type-aware rules catch what tsc does not:
// floating promises, misused promises, and unsafe `any` flowing out of parsed JSON.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    { ignores: ['dist/', 'node_modules/', 'scripts/spec-refresh.mjs', 'eslint.config.mjs'] },
    js.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked,
    {
        languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
        rules: {
            // A leading underscore marks a name that is unused on purpose, as in `const { cursor: _cursor, ...rest } = args`.
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' }],
            // node:test runs every top-level `test()` itself, so its promise needs no await.
            '@typescript-eslint/no-floating-promises': [
                'error',
                { allowForKnownSafeCalls: [{ from: 'package', name: ['test', 'it', 'describe'], package: 'node:test' }] },
            ],
        },
    },
    {
        // Tests stub async interfaces with functions that need no await, pass `clock.now` around, and
        // build template strings from a Secret on purpose to prove that it prints as [redacted].
        files: ['test/**/*.ts'],
        rules: {
            '@typescript-eslint/require-await': 'off',
            '@typescript-eslint/unbound-method': 'off',
            '@typescript-eslint/restrict-template-expressions': 'off',
        },
    },
    {
        // This file makes calls the compiler must refuse, each marked with @ts-expect-error.
        files: ['test/type-guarantees.ts'],
        rules: { '@typescript-eslint/no-unsafe-call': 'off' },
    },
);

import { defineConfig } from 'oxlint';

export default defineConfig({
    plugins: ['import', 'typescript', 'oxc', 'unicorn'],
    env: {
        browser: true,
        es2024: true,
    },
    rules: {
        'import/extensions': ['error', 'ignorePackages'],
        'import/no-default-export': 'error',
        'import/no-duplicates': 'error',
        'prefer-template': 'error',
        'prefer-object-has-own': 'error',
        'prefer-destructuring': 'error',
        eqeqeq: 'error',
        'no-param-reassign': 'error',
        'no-throw-literal': 'error',
        'prefer-promise-reject-errors': 'error',
        'prefer-rest-params': 'error',
        'max-depth': ['error', 4],
        complexity: ['error', 20],
        'no-else-return': 'error',
        'max-lines-per-function': ['error', { max: 200, skipBlankLines: true, skipComments: true }],
        'no-process-exit': 'error',
        'no-process-env': 'error',
        'unicorn/prefer-module': 'error',
        'prefer-node-protocol': 'error',
        'oxc/no-barrel-file': 'error',
        'typescript/ban-ts-comment': 'error',
        'typescript/no-explicit-any': 'error',
        'typescript/consistent-type-definitions': ['error', 'interface'],
        'typescript/consistent-type-imports': [
            'error',
            {
                prefer: 'type-imports',
                fixStyle: 'separate-type-imports',
            },
        ],
        'unicorn/filename-case': ['error', { cases: { kebabCase: true }, multipleFileExtensions: true }],
    },
    overrides: [
        {
            files: ['src/index.ts'],
            rules: {
                'oxc/no-barrel-file': 'off',
            },
        },
        {
            files: ['oxlint.config.ts', 'oxfmt.config.ts', 'knip.config.ts'],
            env: {
                node: true,
            },
            rules: {
                'import/no-default-export': 'off',
            },
        },
        {
            files: ['scripts/**/*.mjs'],
            env: {
                node: true,
            },
            rules: {
                'no-process-env': 'off',
                'no-process-exit': 'off',
                'max-lines-per-function': 'off',
                complexity: 'off',
            },
        },
        {
            files: ['scripts/browser-relay-client.mjs'],
            env: {
                browser: true,
                node: false,
            },
            rules: {
                'import/extensions': 'off',
            },
        },
        {
            files: ['test/**/*.ts'],
            env: {
                node: true,
            },
            rules: {
                'max-lines-per-function': 'off',
                complexity: 'off',
                'no-process-env': 'off',
            },
        },
    ],
});

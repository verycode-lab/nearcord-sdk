import { defineConfig } from 'oxfmt';

export default defineConfig({
    ignorePatterns: ['dist/', 'node_modules/', 'wasm/', '**/*.md', 'LICENSE', 'package-lock.json'],
    printWidth: 120,
    tabWidth: 4,
    useTabs: false,
    singleQuote: true,
    trailingComma: 'all',
    sortImports: {
        newlinesBetween: false,
        groups: [
            'type-import',
            ['value-builtin', 'value-external'],
            'type-internal',
            'value-internal',
            ['type-parent', 'value-parent', 'type-sibling', 'value-sibling', 'type-index', 'value-index'],
            'unknown',
        ],
    },
});

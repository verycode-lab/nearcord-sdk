import type { KnipConfig } from 'knip';

const config: KnipConfig = {
    ignoreExportsUsedInFile: true,
    entry: ['src/index.ts', 'src/wasm.ts', 'src/node.ts', 'test/**/*.test.ts', 'scripts/*.mjs'],
    project: ['src/**/*.ts', 'test/**/*.ts', 'scripts/**/*.mjs'],
};

export default config;

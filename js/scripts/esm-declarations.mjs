// Node loads .ts directly in authoring tests. Published declarations must point
// to the same .js module names as the ESM output, without enabling TS imports.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

for (const name of readdirSync('dist')) {
    if (!name.endsWith('.d.ts')) continue;
    const path = join('dist', name);
    const before = readFileSync(path, 'utf8');
    // Equal-width substitutions retain the offsets in the declaration map.
    const after = before.replaceAll(/(from\s+|import\()(['"])(\.\/[\w./-]+)\.ts\2/g, (_, prefix, quote, stem) => {
        if (!existsSync(join('dist', `${stem}.js`)) || !existsSync(join('dist', `${stem}.d.ts`))) {
            throw new Error(`Missing declaration dependency: ${stem} referenced from ${name}`);
        }
        return `${prefix}${quote}${stem}.js${quote}`;
    });
    if (after !== before) writeFileSync(path, after);
}

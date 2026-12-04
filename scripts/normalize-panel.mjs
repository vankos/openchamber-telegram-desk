import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// esbuild writes a path comment for every bundled module. A worktree that
// reaches dependencies through a node_modules junction resolves them outside
// the checkout, which would otherwise dirty panel/main.js on every build.
const file = resolve(import.meta.dirname, '..', 'panel', 'main.js');
const source = readFileSync(file, 'utf8');
const normalized = source.replace(/^(\s*\/\/ )(.+?\/)?node_modules\//gm, '$1node_modules/');
if (normalized !== source) writeFileSync(file, normalized);

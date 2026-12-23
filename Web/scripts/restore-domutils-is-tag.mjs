import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const fromCheerio = createRequire(require.resolve('cheerio'));
const fromCheerioSelect = createRequire(fromCheerio.resolve('cheerio-select'));
const fromCssSelect = createRequire(fromCheerioSelect.resolve('css-select'));

// Cheerio 1.2 and its selector engine still expect the domutils 3 re-export.
// Keep the fixed domutils traversal implementation and restore just that export.
for (const entry of new Set([
  fromCheerioSelect.resolve('domutils'),
  fromCssSelect.resolve('domutils')
])) {
  const { version } = JSON.parse(readFileSync(join(entry, '../../package.json'), 'utf8'));
  if (!version.startsWith('4.')) {
    throw new Error(`Recheck the Cheerio compatibility patch for domutils ${version}`);
  }
  const reexport = 'export { isTag } from "domhandler";';
  if (!readFileSync(entry, 'utf8').includes(reexport)) {
    appendFileSync(entry, `\n${reexport}\n`);
  }
}

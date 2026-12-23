import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

// Match the old bundled text (with and without Strong) in either line-ending format.
const legacyRstTextHashes = new Set([
  'eaa2e6f8310e32dc4463a31a088618b8174baa7653a95bcbe93d28f299f128bf',
  'af5421b718ffe42b3235f9d610698679915eef494245ed9ae4f81145d8f411ff',
  'a4e9652f7a4589366eef9ee7586865be3092030ca508fd296f0571a62198f3b8',
  '08dccfb480f89f3c2654a47b5d96c434f2ca972283ccf28765450453ee826a54'
]);

function isLegacyRstText(text: Buffer, compressed = false): boolean {
  try {
    const xml = compressed ? gunzipSync(text) : text;
    return legacyRstTextHashes.has(createHash('sha256').update(xml).digest('hex'));
  } catch {
    return false;
  }
}

function upgradeBundledRst(source: string, target: string): boolean {
  const legacyText = path.join(target, 'bible.xml');
  const sourceText = path.join(source, 'bible.xml.gz');
  const targetText = path.join(target, 'bible.xml.gz');
  if (!fs.existsSync(sourceText)) return false;

  const hasLegacyText = fs.existsSync(legacyText);
  const installed = fs.existsSync(targetText) ? fs.readFileSync(targetText) : undefined;
  if (!hasLegacyText && !installed) return false;
  if (hasLegacyText && !isLegacyRstText(fs.readFileSync(legacyText))) return false;

  const needsUpdate = !installed?.equals(fs.readFileSync(sourceText));
  if (needsUpdate) {
    if (installed && !isLegacyRstText(installed, true)) return false;
    const temporary = path.join(target, `bible.xml.gz.${randomUUID()}.tmp`);
    try {
      fs.copyFileSync(sourceText, temporary, fs.constants.COPYFILE_EXCL);
      fs.renameSync(temporary, targetText);
    } finally {
      fs.rmSync(temporary, { force:true });
    }
  }
  if (hasLegacyText) fs.rmSync(legacyText, { force:true });
  return hasLegacyText || needsUpdate;
}

export function seedBundledBibleModules(sourceRoot: string, targetRoot: string): string[] {
  if (!fs.existsSync(sourceRoot)) return [];

  const seeded: string[] = [];
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes:true })) {
    if (!entry.isDirectory()) continue;
    const source = path.join(sourceRoot, entry.name);
    const target = path.join(targetRoot, entry.name);
    if (fs.existsSync(target)) {
      if (entry.name === 'rst' && upgradeBundledRst(source, target)) seeded.push(entry.name);
      continue;
    }
    fs.mkdirSync(targetRoot, { recursive:true });
    fs.cpSync(source, target, { recursive:true });
    seeded.push(entry.name);
  }
  return seeded;
}

// Rebuild the bundled offline data from official MyBible SQLite modules.
// Usage: node scripts/prepare-strong.mjs <RST+.SQLite3> <Стр.dictionary.SQLite3>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { load } from 'cheerio';
import { convertMyBibleModule } from '../dist/mybible-converter.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [biblePath, dictionaryPath] = process.argv.slice(2).map(value => path.resolve(value));
if (!biblePath || !dictionaryPath) throw Error('Pass the RST+ and Russian Strong dictionary SQLite paths.');
fs.mkdirSync(path.join(root, '.tmp'), { recursive:true });
const temporary = fs.mkdtempSync(path.join(root, '.tmp/strong-data-'));
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
try {
  const copiedBible = path.join(temporary, 'RST.SQLite3');
  fs.copyFileSync(biblePath, copiedBible);
  const bible = new Database(copiedBible);
  // RST+ combines Philemon 23–24 and numbers the final verse 24. Split at
  // the explicit name boundary to keep the bundled rst coordinate system.
  const last = bible.prepare('SELECT verse, text FROM verses WHERE book_number=640 AND chapter=1 AND verse>=23 ORDER BY verse').all();
  if (last.length !== 2 || last[0].verse !== 23 || last[1].verse !== 24 || !last[0].text.includes(' Марк,')) throw Error('Unexpected RST+ Philemon numbering; review source before rebuilding.');
  const split = last[0].text.indexOf(' Марк,');
  bible.prepare('DELETE FROM verses WHERE book_number=640 AND chapter=1 AND verse>=23').run();
  const insert = bible.prepare('INSERT INTO verses (book_number,chapter,verse,text) VALUES (640,1,?,?)');
  insert.run(23, last[0].text.slice(0, split));
  insert.run(24, last[0].text.slice(split + 1));
  insert.run(25, last[1].text);
  bible.close();
  const preview = path.join(temporary, 'data.bnm');
  await convertMyBibleModule({ biblePath:copiedBible, footnotesPath:false, referenceManifestPath:path.join(root, 'Api/Modules/rst/manifest.xml'), outputPath:preview, shortName:'rst-strong', allowUnmappedPreview:true });
  const zip = await JSZip.loadAsync(fs.readFileSync(preview));
  const xml = await zip.file('bible.xml').async('string');
  const source = load(xml, { xml:true });
  const reference = load(fs.readFileSync(path.join(root, 'Api/Modules/rst/bible.xml'), 'utf8'), { xml:true });
  const coordinates = $ => new Set($('VERS').toArray().map(v => [$(v).closest('BIBLEBOOK').attr('bnumber'), $(v).closest('CHAPTER').attr('cnumber'), $(v).attr('vnumber')].join(':')));
  const sourceKeys = coordinates(source), referenceKeys = coordinates(reference);
  if (sourceKeys.size !== referenceKeys.size || [...sourceKeys].some(key => !referenceKeys.has(key))) throw Error('RST+ coordinates differ from rst; review mapping before rebuilding.');
  const moduleDir = path.join(root, 'Api/Modules/rst-strong');
  fs.mkdirSync(moduleDir, { recursive:true });
  const manifest = fs.readFileSync(path.join(root, 'Api/Modules/rst/manifest.xml'), 'utf8')
    .replace(/[ \t]+(?=\r?$)/gm, '')
    .replace('ShortName="rst"', 'ShortName="rst-strong"')
    .replace('Name="Русский синодальный перевод"', 'Name="Синодальный перевод со Стронгом"');
  fs.writeFileSync(path.join(moduleDir, 'manifest.xml'), manifest);
  fs.writeFileSync(path.join(moduleDir, 'bible.xml.gz'), gzipSync(xml, { level:9 }));
  const dictionary = new Database(dictionaryPath, { readonly:true, fileMustExist:true });
  const info = Object.fromEntries(dictionary.prepare('SELECT name,value FROM info').all().map(row => [row.name,row.value]));
  const entries = Object.fromEntries(dictionary.prepare('SELECT topic,definition FROM dictionary').all().filter(row => /^[HG][1-9]\d*$/.test(row.topic)).map(row => [row.topic,row.definition]));
  dictionary.close();
  const assetDir = path.join(root, 'Web/assets/strong');
  fs.mkdirSync(assetDir, { recursive:true });
  fs.writeFileSync(path.join(assetDir, 'ru.json.gz'), gzipSync(JSON.stringify({ name:info.description, attribution:info.detailed_info, sourceUrl:'https://mybible.zone/ru/modules/', entries }), { level:9 }));
  const provenance = { sources:[
    { url:'https://mybible.zone/repository/modules/RST%2B.zip', sha256:sha256(biblePath) },
    { url:'https://mybible.zone/repository/modules/%D0%A1%D1%82%D1%80.dictionary.zip', sha256:sha256(dictionaryPath), attribution:info.detailed_info }
  ], coordinateAdjustment:'Philemon 23–24 is split at Марк; source 24 becomes 25, matching bundled rst.', verses:sourceKeys.size, entries:Object.keys(entries).length };
  fs.writeFileSync(path.join(assetDir, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  fs.writeFileSync(path.join(moduleDir, 'source.json'), JSON.stringify(provenance.sources[0], null, 2) + '\n');
  console.log(JSON.stringify({ verses:sourceKeys.size, entries:Object.keys(entries).length }));
} finally {
  fs.rmSync(temporary, { recursive:true, force:true });
}

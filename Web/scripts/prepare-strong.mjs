// Rebuild the bundled offline data from official MyBible SQLite modules.
// Usage: node scripts/prepare-strong.mjs <RST+.SQLite3> <Стр.dictionary.SQLite3> [RST+.commentaries.SQLite3]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { load } from 'cheerio';
import { convertMyBibleModule } from '../dist/mybible-converter.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const moduleDir = path.join(root, 'Api/Modules/rst');
const manifestPath = path.join(moduleDir, 'manifest.xml');
const bibleFile = path.join(moduleDir, 'bible.xml.gz');
const [biblePath, dictionaryPath, explicitFootnotesPath] = process.argv.slice(2).map(value => path.resolve(value));
if (!biblePath || !dictionaryPath) throw Error('Pass the RST+ and Russian Strong dictionary SQLite paths.');
const footnotesPath = explicitFootnotesPath ?? biblePath.replace(/\.SQLite3$/i, '.commentaries.SQLite3');
if (footnotesPath === biblePath || !fs.existsSync(footnotesPath)) {
  throw Error('Pass the RST+ footnotes SQLite path or place it alongside the Bible source.');
}
fs.mkdirSync(path.join(root, '.tmp'), { recursive:true });
const temporary = fs.mkdtempSync(path.join(root, '.tmp/strong-data-'));
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function verseCoordinates($, verse) {
  return [$(verse).closest('BIBLEBOOK').attr('bnumber'), $(verse).parent().attr('cnumber'), $(verse).attr('vnumber')].join(':');
}

function verseWords(text) {
  return Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’\-][\p{L}\p{M}\p{N}]+)*/gu), match => ({
    start:match.index,
    end:match.index + match[0].length,
    key:match[0].normalize('NFC').toLowerCase().replaceAll('ё', 'е').replaceAll('\u0301', '')
  }));
}

function readSourceVerse(verse) {
  let text = '';
  const strongAnchors = [];
  const notes = [];
  function read(nodes) {
    for (const node of nodes) {
      if (node.type === 'text') text += node.data;
      else if (node.name === 'GRAM') strongAnchors.push({ offset:text.length, number:node.attribs.str });
      else if (node.name === 'BR') text += ' ';
      else if (node.name === 'NOTE') notes.push({ offset:text.length, node });
      else if (node.children) read(node.children);
    }
  }
  read(verse.children);
  const words = verseWords(text);
  let index = -1;
  for (const { offset, number } of strongAnchors) {
    while (words[index + 1]?.end <= offset) index++;
    if (words[index + 1]?.start < offset) continue;
    if (index >= 0 && /^[HG][1-9]\d*$/.test(number)) (words[index].numbers ??= new Set()).add(number);
  }
  return { text, words, notes };
}

function alignWords(target, source) {
  if (target.length === source.length && target.every((word, index) => word.key === source[index].key)) return source;

  // Some verses use different spelling or wording. Only transfer numbers
  // to words shared by both editions, keeping their original order.
  const lengths = Array.from({ length:target.length + 1 }, () => new Uint16Array(source.length + 1));
  for (let i = target.length - 1; i >= 0; i--) {
    for (let j = source.length - 1; j >= 0; j--) {
      lengths[i][j] = target[i].key === source[j].key
        ? 1 + lengths[i + 1][j + 1]
        : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const aligned = [];
  for (let i = 0, j = 0; i < target.length && j < source.length;) {
    if (target[i].key === source[j].key) aligned[i++] = source[j++];
    else if (lengths[i + 1][j] > lengths[i][j + 1]) i++;
    else j++;
  }
  return aligned;
}

function escapeXml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function footnoteOffset(text, words, source, offset) {
  const index = source.words.findLastIndex(word => word.end <= offset);
  const nextWord = source.words[index + 1];
  if (!nextWord) return text.length;
  if (nextWord.start < offset) return text.length;
  if (index < 0) return 0;

  const anchor = source.words[index];
  const matchingWords = words.filter(word => word.key === anchor.key);
  const sameWordOrder = words.length === source.words.length
    && words.every((word, i) => word.key === source.words[i].key);
  const match = sameWordOrder ? words[index]
    : matchingWords.length === 1 && source.words.filter(word => word.key === anchor.key).length === 1
      ? matchingWords[0] : undefined;
  // Keep the note on its verse when the wording does not identify a unique anchor.
  if (!match) return text.length;
  const punctuation = source.text.slice(anchor.end, offset).trimEnd();
  return text.startsWith(punctuation, match.end) ? match.end + punctuation.length : match.end;
}

function addAnnotations(text, source, serializeNote) {
  const words = verseWords(text);
  const aligned = alignWords(words, source.words);
  const anchors = [];
  for (const [index, word] of words.entries()) {
    const numbers = aligned[index]?.numbers;
    if (numbers?.size) anchors.push({ offset:word.end, xml:`<GRAM str="${[...numbers].join(' ')}"/>` });
  }
  for (const { offset, node } of source.notes) {
    anchors.push({ offset:footnoteOffset(text, words, source, offset), xml:serializeNote(node) });
  }
  if (source.notes.length) anchors.sort((a, b) => a.offset - b.offset);

  let result = '';
  let end = 0;
  for (const { offset, xml } of anchors) {
    result += escapeXml(text.slice(end, offset)) + xml;
    end = offset;
  }
  return result + escapeXml(text.slice(end));
}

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
  const { footnoteRecordsSource, footnoteRecordsPreserved } = await convertMyBibleModule({
    biblePath:copiedBible, footnotesPath, referenceManifestPath:manifestPath, outputPath:preview,
    shortName:'rst', allowUnmappedPreview:true, requireResolvedFootnotes:true, preserveAllFootnotes:true
  });
  if (!footnoteRecordsSource || footnoteRecordsSource !== footnoteRecordsPreserved) {
    throw Error('The RST+ footnotes were not transferred in full.');
  }
  const zip = await JSZip.loadAsync(fs.readFileSync(preview));
  const xml = await zip.file('bible.xml').async('string');
  const source = load(xml, { xml:true });
  const referenceXml = gunzipSync(fs.readFileSync(bibleFile)).toString('utf8');
  const reference = load(referenceXml, { xml:true });
  reference('NOTE').remove();
  const sourceVerses = new Map(source('VERS').toArray().map(verse => [verseCoordinates(source, verse), verse]));
  const referenceVerses = reference('VERS').toArray();
  if (sourceVerses.size !== referenceVerses.length || referenceVerses.some(verse => !sourceVerses.has(verseCoordinates(reference, verse)))) {
    throw Error('RST+ coordinates differ from rst; review mapping before rebuilding.');
  }
  let verseIndex = 0;
  const mergedXml = referenceXml.replace(/(<VERS\b[^>]*>)[\s\S]*?(<\/VERS>)/g, (_, open, close) => {
    const verse = referenceVerses[verseIndex++];
    const sourceVerse = sourceVerses.get(verseCoordinates(reference, verse));
    return open + addAnnotations(reference(verse).text(), readSourceVerse(sourceVerse), node => source.xml(node)) + close;
  });
  if (verseIndex !== referenceVerses.length) {
    throw Error('Unexpected RST verse markup; review source before rebuilding.');
  }
  const modulePackage = new JSZip();
  modulePackage.file('manifest.xml', fs.readFileSync(manifestPath), { date:new Date('2000-01-01T00:00:00Z') });
  modulePackage.file('bible.xml', mergedXml, { date:new Date('2000-01-01T00:00:00Z') });
  const packageBytes = await modulePackage.generateAsync({ type:'nodebuffer', compression:'DEFLATE', compressionOptions:{ level:9 } });
  const dictionary = new Database(dictionaryPath, { readonly:true, fileMustExist:true });
  const info = Object.fromEntries(dictionary.prepare('SELECT name,value FROM info').all().map(row => [row.name,row.value]));
  const entries = Object.fromEntries(dictionary.prepare('SELECT topic,definition FROM dictionary').all().filter(row => /^[HG][1-9]\d*$/.test(row.topic)).map(row => [row.topic,row.definition]));
  dictionary.close();
  const assetDir = path.join(root, 'Web/assets/strong');
  fs.mkdirSync(assetDir, { recursive:true });
  fs.writeFileSync(path.join(assetDir, 'ru.json.gz'), gzipSync(JSON.stringify({ name:info.description, attribution:info.detailed_info, sourceUrl:'https://mybible.zone/ru/modules/', entries }), { level:9 }));
  const provenance = { sources:[
    { url:'https://mybible.zone/repository/modules/RST%2B.zip', sha256:sha256(biblePath),
      footnotes:{ sha256:sha256(footnotesPath), count:footnoteRecordsPreserved } },
    { url:'https://mybible.zone/repository/modules/%D0%A1%D1%82%D1%80.dictionary.zip', sha256:sha256(dictionaryPath), attribution:info.detailed_info }
  ], coordinateAdjustment:'Philemon 23–24 is split at Марк; source 24 becomes 25, matching bundled rst.', verses:sourceVerses.size, entries:Object.keys(entries).length };
  fs.writeFileSync(bibleFile, gzipSync(mergedXml, { level:9 }));
  fs.writeFileSync(path.join(moduleDir, 'rst.bnm'), packageBytes);
  fs.writeFileSync(path.join(assetDir, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  fs.writeFileSync(path.join(moduleDir, 'source.json'), JSON.stringify(provenance.sources[0], null, 2) + '\n');
  console.log(JSON.stringify({ verses:sourceVerses.size, footnotes:footnoteRecordsPreserved, entries:Object.keys(entries).length }));
} finally {
  fs.rmSync(temporary, { recursive:true, force:true });
}

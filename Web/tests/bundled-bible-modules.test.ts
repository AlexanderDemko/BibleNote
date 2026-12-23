import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { seedBundledBibleModules } from '../src/bundled-bible-modules.js';

const bundledModules = fileURLToPath(new URL('../../Api/Modules/', import.meta.url));

test('a fresh install gets RST with Strong and footnotes in both module formats', async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'biblenote-bundled-rst-'));
  try {
    assert.deepEqual(seedBundledBibleModules(bundledModules, target).sort(), ['kjv', 'rst']);
    const rst = path.join(target, 'rst');
    const xml = gunzipSync(fs.readFileSync(path.join(rst, 'bible.xml.gz')));
    const module = await JSZip.loadAsync(fs.readFileSync(path.join(rst, 'rst.bnm')));
    assert.deepEqual(await module.file('bible.xml')?.async('nodebuffer'), xml);
    const text = xml.toString('utf8');
    assert.equal(text.match(/<NOTE\b/g)?.length, 109);
    assert.ok(text.includes('<GRAM str="'));
  } finally {
    fs.rmSync(target, { recursive:true, force:true });
  }
});

test('bundled Bible modules are installed once without replacing user modules', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biblenote-modules-'));
  try {
    const source = path.join(root, 'source');
    const target = path.join(root, 'target');
    fs.mkdirSync(path.join(source, 'rst'), { recursive:true });
    fs.mkdirSync(path.join(source, 'kjv'), { recursive:true });
    fs.mkdirSync(path.join(target, 'rst'), { recursive:true });
    fs.writeFileSync(path.join(source, 'rst', 'manifest.xml'), 'bundled');
    fs.writeFileSync(path.join(source, 'kjv', 'manifest.xml'), 'bundled');
    fs.writeFileSync(path.join(target, 'rst', 'manifest.xml'), 'user');

    assert.deepEqual(seedBundledBibleModules(source, target), ['kjv']);
    assert.equal(fs.readFileSync(path.join(target, 'rst', 'manifest.xml'), 'utf8'), 'user');
    assert.equal(fs.readFileSync(path.join(target, 'kjv', 'manifest.xml'), 'utf8'), 'bundled');
    assert.deepEqual(seedBundledBibleModules(source, target), []);
  } finally {
    fs.rmSync(root, { recursive:true, force:true });
  }
});

test('only the previous bundled RST with Strong gets updated with footnotes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biblenote-rst-footnotes-upgrade-'));
  try {
    const bundled = fs.readFileSync(path.join(bundledModules, 'rst', 'bible.xml.gz'));
    const xml = gunzipSync(bundled).toString('utf8');
    const previous = xml.replace(/<NOTE\b[^>]*>[\s\S]*?<\/NOTE>/g, '');
    for (const [fileName, encode] of [
      ['bible.xml', (text: string) => Buffer.from(text)],
      ['bible.xml.gz', (text: string) => gzipSync(text)]
    ] as const) {
      const target = path.join(root, fileName);
      const rst = path.join(target, 'rst');
      fs.mkdirSync(rst, { recursive:true });
      const installed = path.join(rst, fileName);
      const manifest = path.join(rst, 'manifest.xml');
      fs.writeFileSync(manifest, 'installed manifest and mappings');

      const custom = encode(previous.replace('В начале', 'Сначала'));
      fs.writeFileSync(installed, custom);
      assert.deepEqual(seedBundledBibleModules(bundledModules, target), ['kjv']);
      assert.deepEqual(fs.readFileSync(installed), custom);

      fs.writeFileSync(installed, encode(previous));
      assert.deepEqual(seedBundledBibleModules(bundledModules, target), ['rst']);
      assert.equal(fs.existsSync(path.join(rst, 'bible.xml')), false);
      assert.deepEqual(fs.readFileSync(path.join(rst, 'bible.xml.gz')), bundled);
      assert.equal(fs.readFileSync(manifest, 'utf8'), 'installed manifest and mappings');
      assert.deepEqual(seedBundledBibleModules(bundledModules, target), []);
    }
  } finally {
    fs.rmSync(root, { recursive:true, force:true });
  }
});

test('existing bundled RST gains Strong markup and keeps its installed manifest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biblenote-rst-upgrade-'));
  try {
    const source = path.join(root, 'source');
    const target = path.join(root, 'target');
    const sourceRst = path.join(source, 'rst');
    const targetRst = path.join(target, 'rst');
    fs.mkdirSync(sourceRst, { recursive:true });
    fs.mkdirSync(targetRst, { recursive:true });
    const bundled = fs.readFileSync(new URL('../../Api/Modules/rst/bible.xml.gz', import.meta.url));
    const legacy = gunzipSync(bundled).toString('utf8')
      .replace(/<GRAM str="[HG0-9 ]+"\/>|<NOTE\b[^>]*>[\s\S]*?<\/NOTE>/g, '');
    const legacyFile = path.join(targetRst, 'bible.xml');
    const manifest = path.join(targetRst, 'manifest.xml');
    fs.writeFileSync(path.join(sourceRst, 'bible.xml.gz'), bundled);
    fs.writeFileSync(manifest, 'installed manifest and mappings');
    fs.writeFileSync(legacyFile, 'custom translation text');
    assert.deepEqual(seedBundledBibleModules(source, target), []);
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), 'custom translation text');

    fs.writeFileSync(legacyFile, legacy);
    assert.deepEqual(seedBundledBibleModules(source, target), ['rst']);
    assert.equal(fs.existsSync(legacyFile), false);
    assert.deepEqual(fs.readFileSync(path.join(targetRst, 'bible.xml.gz')), bundled);
    assert.equal(fs.readFileSync(manifest, 'utf8'), 'installed manifest and mappings');
    assert.deepEqual(seedBundledBibleModules(source, target), []);
  } finally {
    fs.rmSync(root, { recursive:true, force:true });
  }
});

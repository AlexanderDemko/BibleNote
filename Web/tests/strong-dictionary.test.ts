import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from 'cheerio';
import { normalizeStrongNumber, sanitizeStrongDefinition, strongDictionaryEntry } from '../src/strong-dictionary.js';

test('Strong numbers keep Hebrew and Greek distinct and normalize padded input', () => {
  assert.equal(normalizeStrongNumber(' h0001 '), 'H1');
  assert.equal(normalizeStrongNumber('g26'), 'G26');
  for (const invalid of ['26', 'G0', 'G26<script>', '../H1', 'G1 H2', 'H123456']) assert.equal(normalizeStrongNumber(invalid), null);
});

test('dictionary HTML preserves definitions and Strong links without executable or external content', () => {
  const html = sanitizeStrongDefinition('<b onclick="evil()">λόγος</b><script>evil()</script><img src="http://tracker/" onerror="evil()"><a href="S:G00026" style="color:red">любовь</a><a href="javascript:evil()">опасно</a><iframe src="https://tracker/">embedded</iframe>');
  const $ = load(html);
  assert.equal($('b').text(), 'λόγος');
  assert.equal($('a').length, 1);
  assert.equal($('a').attr('data-strong-number'), 'G26');
  assert.equal($('a').attr('href'), '#');
  assert.doesNotMatch(html, /evil|tracker|onclick|style=|<img|<script|<iframe/);
});

test('bundled Russian dictionary works offline for both languages and missing entries', () => {
  const hebrew = strongDictionaryEntry('H0001');
  const greek = strongDictionaryEntry('G26');
  assert.equal(hebrew.found, true);
  assert.match(load(hebrew.html).text(), /отец/i);
  assert.match(load(greek.html).text(), /любовь/i);
  assert.match(greek.attribution, /Цитата из Библии/);
  assert.equal(strongDictionaryEntry('G99999').found, false);
});

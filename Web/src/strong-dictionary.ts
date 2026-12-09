import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { load } from 'cheerio';

export function normalizeStrongNumber(value: string): string | null {
  const match = /^([HG])0*([1-9]\d{0,4})$/i.exec(value.trim());
  return match ? match[1].toUpperCase() + Number(match[2]) : null;
}

// Dictionary modules contain HTML and MyBible links, never application markup.
export function sanitizeStrongDefinition(html: string): string {
  const $ = load(html, {}, false);
  $('script, style, iframe, object, embed, svg, math, template, link, meta, base').remove();
  const allowed = new Set(['b', 'strong', 'i', 'em', 'p', 'br', 'ul', 'ol', 'li', 'sup', 'sub', 'blockquote', 'table', 'tbody', 'tr', 'td', 'th', 'a']);
  $('*').each((_index, element) => {
    if (element.type !== 'tag') return;
    const tag = $(element);
    const number = element.name === 'a' ? normalizeStrongNumber((tag.attr('href') ?? '').replace(/^S:/i, '')) : null;
    for (const attribute of Object.keys(element.attribs)) tag.removeAttr(attribute);
    if (!allowed.has(element.name)) tag.replaceWith(tag.contents());
    else if (element.name === 'a') {
      if (number) tag.attr('href', '#').attr('data-strong-number', number);
      else tag.replaceWith(tag.contents());
    }
  });
  return $.html();
}

type DictionaryData = { name: string; attribution: string; sourceUrl: string; entries: Record<string, string> };
let bundledDictionary: DictionaryData | undefined;

export function strongDictionaryEntry(value: string) {
  const number = normalizeStrongNumber(value);
  if (!number) throw new Error('Укажите номер Стронга с префиксом H или G, например G26.');
  bundledDictionary ??= JSON.parse(gunzipSync(fs.readFileSync(new URL('../assets/strong/ru.json.gz', import.meta.url))).toString('utf8')) as DictionaryData;
  const definition = bundledDictionary.entries[number];
  return {
    number, found:definition !== undefined,
    html:definition === undefined ? '' : sanitizeStrongDefinition(definition),
    dictionaryName:bundledDictionary.name,
    attribution:bundledDictionary.attribution,
    sourceUrl:bundledDictionary.sourceUrl
  };
}

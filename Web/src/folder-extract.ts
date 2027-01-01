import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { htmlToText } from './html.js';

export const folderSourceExtensions = new Set(['.html', '.htm', '.txt', '.doc', '.docx', '.pdf']);
export const pdfExtractionVersion = 4;
export const wordExtractionVersion = 3;

export type FolderExtractionQuality = 'textual' | 'heuristic' | 'requires_ocr';

export type FolderExtractionResult = {
  format: 'html' | 'text' | 'doc' | 'docx' | 'pdf';
  html: string;
  text: string;
  quality: FolderExtractionQuality;
  qualityMessage: string;
  warnings: string[];
};

export type LegacyDocConverter = (sourcePath: string, targetDocxPath: string) => Promise<void>;

export type FolderExtractionOptions = {
  legacyDocConverter?: LegacyDocConverter;
};

export class WordComUnavailableError extends Error {
  readonly code = 'WORD_COM_UNAVAILABLE';

  constructor(message: string) {
    super(message);
    this.name = 'WordComUnavailableError';
  }
}

const wordDocConversionScript = String.raw`
$ErrorActionPreference = 'Stop'
$word = $null
$document = $null
$exitCode = 0
try {
  try {
    $word = New-Object -ComObject Word.Application
  } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    $exitCode = 41
  }
  if ($exitCode -eq 0) {
    try {
      $word.Visible = $false
      $word.DisplayAlerts = 0
      try { $word.AutomationSecurity = 3 } catch {}
      $document = $word.Documents.Open($env:BIBLENOTE_DOC_INPUT, $false, $true)
      $document.SaveAs2($env:BIBLENOTE_DOC_OUTPUT, 16)
    } catch {
      [Console]::Error.WriteLine($_.Exception.Message)
      $exitCode = 42
    }
  }
} finally {
  if ($null -ne $document) {
    try { $document.Close(0) } catch {}
    try { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($document) | Out-Null } catch {}
  }
  if ($null -ne $word) {
    try { $word.Quit() } catch {}
    try { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($word) | Out-Null } catch {}
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
exit $exitCode
`;

export async function convertLegacyDocWithWordCom(sourcePath: string, targetDocxPath: string): Promise<void> {
  if (process.platform !== 'win32') {
    throw new WordComUnavailableError(`Microsoft Word COM is available only on Windows; current platform is ${process.platform}.`);
  }
  const encodedCommand = Buffer.from(wordDocConversionScript, 'utf16le').toString('base64');
  await new Promise<void>((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
      {
        windowsHide:true,
        timeout:120_000,
        maxBuffer:1024 * 1024,
        env:{
          ...process.env,
          BIBLENOTE_DOC_INPUT:path.resolve(sourcePath),
          BIBLENOTE_DOC_OUTPUT:path.resolve(targetDocxPath)
        }
      },
      (error, _stdout, stderr) => {
        if (!error) return resolve();
        const exitCode = (error as { code?: unknown }).code;
        const detail = String(stderr || error.message).trim();
        if (exitCode === 41 || exitCode === 'ENOENT') {
          return reject(new WordComUnavailableError(
            detail
              ? `Microsoft Word is not installed or its COM server is unavailable: ${detail}`
              : 'Microsoft Word is not installed or its COM server is unavailable.'
          ));
        }
        reject(new Error(`Microsoft Word could not convert the .doc file${detail ? `: ${detail}` : '.'}`));
      }
    );
  });
}

type PdfLine = {
  y: number;
  height: number;
  items: Array<{ x: number; width: number; text: string }>;
};

type PdfTextItem = {
  str: string;
  transform: number[];
  width: number;
  height: number;
};

const windows1251Decoder = new TextDecoder('windows-1251');

function repairWindows1251Run(text: string): string {
  const characters = [...text];
  const legacyCyrillicBytes = characters.filter(character => {
    const code = character.codePointAt(0) ?? 0;
    return (code >= 0xc0 && code <= 0xff) || code === 0xa8 || code === 0xb8;
  }).length;
  if (legacyCyrillicBytes < 2) return text;

  const decoded = windows1251Decoder.decode(Uint8Array.from(characters, character => character.codePointAt(0) ?? 0));
  const decodedLetters = decoded.match(/\p{L}/gu)?.length ?? 0;
  const decodedCyrillic = decoded.match(/[\u0400-\u04ff]/gu)?.length ?? 0;
  const originalCyrillic = text.match(/[\u0400-\u04ff]/gu)?.length ?? 0;
  if (decodedCyrillic <= originalCyrillic || decodedCyrillic < Math.ceil(decodedLetters * 0.65)) return text;
  return decoded;
}

export function repairPdfTextEncoding(text: string): string {
  return text.replace(/[\u0000-\u00ff]+/gu, run => repairWindows1251Run(run));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeDocumentHtml(rawHtml: string, title: string): string {
  const $ = cheerio.load(rawHtml);
  $('script,noscript,iframe,object,embed,form,input,button,textarea,select,base').remove();
  $('meta[http-equiv],link[rel="preload"],link[rel="modulepreload"]').remove();
  $('*').each((_, element) => {
    const attributes = 'attribs' in element ? element.attribs : {};
    for (const attribute of Object.keys(attributes ?? {})) {
      if (/^on/i.test(attribute) || attribute.toLowerCase() === 'srcdoc') $(element).removeAttr(attribute);
    }
    for (const attribute of ['href', 'src', 'action', 'formaction']) {
      const value = $(element).attr(attribute)?.trim();
      if (!value) continue;
      if (/^(?:javascript|vbscript|file):/i.test(value)) $(element).removeAttr(attribute);
      if (/^data:/i.test(value) && !(attribute === 'src' && /^data:image\//i.test(value))) {
        $(element).removeAttr(attribute);
      }
    }
  });
  if (!$('title').length) $('head').append(`<title>${escapeHtml(title)}</title>`);
  return $.html();
}

type WordRunMetadata = {
  text: string;
  color?: string;
};

type WordParagraphLayout = {
  outlineLevel?: number;
  start?: number;
  end?: number;
  firstLine?: number;
  hanging?: number;
  before?: number;
  after?: number;
  line?: number;
  lineRule?: string;
  alignment?: string;
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
};

type WordParagraphMetadata = {
  text: string;
  directNumId?: string;
  list?: WordListItem;
  layout: WordParagraphLayout;
  runs: WordRunMetadata[];
  figure?: { id: string; role: 'image' | 'caption'; width?: number };
};

type WordStyleMetadata = {
  basedOn?: string;
  numbering: WordNumberingReference;
  paragraph: WordParagraphLayout;
  run: Pick<WordParagraphLayout, 'fontFamily' | 'fontSize' | 'bold'> & { color?: string };
};

type WordNumberingReference = { numId?: string; level?: number; styleId?: string };

type WordListLevel = {
  format?: string;
  marker?: string;
  start?: number;
  restart?: number;
  styleId?: string;
  layout: WordParagraphLayout;
};

type WordListItem = {
  numId: string;
  level: number;
  format: string;
  value: number;
  marker?: string;
};

function wordXmlChild($: cheerio.CheerioAPI, element: any, name: string): cheerio.Cheerio<any> {
  return $(element).children(`w\\:${name}`).first();
}

function wordXmlValue(element: cheerio.Cheerio<any>, name = 'w:val'): string | undefined {
  const value = element.attr(name) ?? element.attr(name.replace(/^w:/, ''));
  return value == null || value === '' ? undefined : value;
}

function wordXmlNumber(value: string | undefined): number | undefined {
  if (value == null || !/^-?\d+(?:\.\d+)?$/u.test(value)) return undefined;
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : undefined;
}

function wordBooleanProperty(element: cheerio.Cheerio<any>): boolean | undefined {
  if (!element.length) return undefined;
  const value = wordXmlValue(element);
  return value == null || !['0', 'false', 'off', 'none'].includes(value.toLocaleLowerCase('en-US'));
}

function mergeDefined<T extends object>(base: T, override: Partial<T>): T {
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) (result as Record<string, unknown>)[key] = value;
  }
  return result;
}

function readWordParagraphLayout($: cheerio.CheerioAPI, properties: cheerio.Cheerio<any>): WordParagraphLayout {
  if (!properties.length) return {};
  const indentation = properties.children('w\\:ind').first();
  const spacing = properties.children('w\\:spacing').first();
  const runProperties = properties.children('w\\:rPr').first();
  const fontSize = wordXmlNumber(wordXmlValue(runProperties.children('w\\:sz').first()));
  return {
    outlineLevel:wordXmlNumber(wordXmlValue(properties.children('w\\:outlineLvl').first())),
    start:wordXmlNumber(indentation.attr('w:start') ?? indentation.attr('w:left')),
    end:wordXmlNumber(indentation.attr('w:end') ?? indentation.attr('w:right')),
    firstLine:wordXmlNumber(indentation.attr('w:firstLine')),
    hanging:wordXmlNumber(indentation.attr('w:hanging')),
    before:wordXmlNumber(spacing.attr('w:before')),
    after:wordXmlNumber(spacing.attr('w:after')),
    line:wordXmlNumber(spacing.attr('w:line')),
    lineRule:spacing.attr('w:lineRule'),
    alignment:wordXmlValue(properties.children('w\\:jc').first()),
    fontSize:fontSize == null ? undefined : fontSize / 2,
    bold:wordBooleanProperty(runProperties.children('w\\:b').first())
  };
}

function readWordRunStyle($: cheerio.CheerioAPI, properties: cheerio.Cheerio<any>): WordStyleMetadata['run'] {
  if (!properties.length) return {};
  const fontSize = wordXmlNumber(wordXmlValue(properties.children('w\\:sz').first()));
  const rawColor = wordXmlValue(properties.children('w\\:color').first());
  const color = rawColor && /^[0-9a-f]{6}$/iu.test(rawColor) ? rawColor.toUpperCase() : undefined;
  const fonts = properties.children('w\\:rFonts').first();
  const fontFamily = fonts.attr('w:ascii') ?? fonts.attr('w:hAnsi');
  return {
    color,
    fontFamily:fontFamily && /^[\p{L}\d _-]{1,100}$/u.test(fontFamily) ? fontFamily : undefined,
    fontSize:fontSize == null ? undefined : fontSize / 2,
    bold:wordBooleanProperty(properties.children('w\\:b').first())
  };
}

function readWordNumberingReference(properties: cheerio.Cheerio<any>): WordNumberingReference {
  const numbering = properties.children('w\\:numPr').first();
  return {
    numId:wordXmlValue(numbering.children('w\\:numId').first()),
    level:wordXmlNumber(wordXmlValue(numbering.children('w\\:ilvl').first()))
  };
}

function readWordListLevel($: cheerio.CheerioAPI, level: cheerio.Cheerio<any>): WordListLevel {
  return {
    format:wordXmlValue(level.children('w\\:numFmt').first()),
    marker:level.children('w\\:lvlText').attr('w:val'),
    start:wordXmlNumber(wordXmlValue(level.children('w\\:start').first())),
    restart:wordXmlNumber(wordXmlValue(level.children('w\\:lvlRestart').first())),
    styleId:wordXmlValue(level.children('w\\:pStyle').first()),
    layout:readWordParagraphLayout($, level.children('w\\:pPr').first())
  };
}

function createWordListReader(source: string, resolveStyle: (id: string) => WordStyleMetadata) {
  const $ = cheerio.load(source, { xmlMode:true });
  const abstracts = new Map<string, { levels: Map<number, WordListLevel>; styleLink?: string }>();
  $('w\\:abstractNum').each((_, element) => {
    const abstract = $(element);
    const id = abstract.attr('w:abstractNumId');
    if (!id) return;
    const levels = new Map<number, WordListLevel>();
    abstract.children('w\\:lvl').each((_, element) => {
      const level = $(element);
      levels.set(wordXmlNumber(level.attr('w:ilvl')) ?? 0, readWordListLevel($, level));
    });
    abstracts.set(id, { levels, styleLink:wordXmlValue(abstract.children('w\\:numStyleLink').first()) });
  });
  const instances = new Map<string, { abstractId: string; overrides: Map<number, WordListLevel> }>();
  $('w\\:num').each((_, element) => {
    const num = $(element);
    const id = num.attr('w:numId');
    const abstractId = wordXmlValue(num.children('w\\:abstractNumId').first());
    if (!id || !abstractId) return;
    const overrides = new Map<number, WordListLevel>();
    num.children('w\\:lvlOverride').each((_, element) => {
      const override = $(element);
      const level = wordXmlNumber(override.attr('w:ilvl'));
      if (level == null) return;
      const properties = readWordListLevel($, override.children('w\\:lvl').first());
      properties.start = wordXmlNumber(wordXmlValue(override.children('w\\:startOverride').first())) ?? properties.start;
      overrides.set(level, properties);
    });
    instances.set(id, { abstractId, overrides });
  });

  const resolvedLevels = new Map<string, Map<number, WordListLevel>>();
  function getLevels(numId: string, seen = new Set<string>()): Map<number, WordListLevel> | undefined {
    if (seen.has(numId)) return;
    if (resolvedLevels.has(numId)) return resolvedLevels.get(numId);
    const instance = instances.get(numId);
    const abstract = instance && abstracts.get(instance.abstractId);
    if (!instance || !abstract) return;
    seen.add(numId);
    const linkedId = abstract.styleLink && resolveStyle(abstract.styleLink).numbering.numId;
    const levels = new Map((linkedId ? getLevels(linkedId, seen) : undefined) ?? abstract.levels);
    for (const [level, override] of instance.overrides) {
      const base = levels.get(level) ?? { layout:{} };
      levels.set(level, { ...mergeDefined(base, override), layout:mergeDefined(base.layout, override.layout) });
    }
    resolvedLevels.set(numId, levels);
    return levels;
  }

  const styleInstances = new Map<string, string>();
  for (const [id, instance] of instances) {
    if (instance.overrides.size) continue;
    for (const level of getLevels(id)?.values() ?? []) {
      if (level.styleId && !styleInstances.has(level.styleId)) styleInstances.set(level.styleId, id);
    }
  }
  const currentInstances = new Map<string, string>();
  const counters = new Map<string, Map<number, number>>();

  return (direct: WordNumberingReference, style: WordNumberingReference, styleId: string | undefined) => {
    if (direct.numId === '0') return;
    const styleNumId = style.numId ?? (styleId && styleInstances.get(styleId));
    const numId = direct.numId ?? (styleNumId && (currentInstances.get(styleNumId) ?? styleNumId));
    if (!numId || numId === '0') return;
    const levels = getLevels(numId);
    if (!levels) return;
    const styleLevel = [...levels].find(([, level]) => level.styleId
      && (level.styleId === styleId || level.styleId === style.styleId))?.[0];
    const level = direct.level ?? styleLevel ?? style.level ?? 0;
    const definition = levels.get(level);
    if (!definition) return;

    // A restart applied to the first paragraph creates a new numbering instance in Word.
    // Later paragraphs of the same style can continue that instance through their style alone.
    if (direct.numId && styleNumId && instances.get(numId)?.abstractId === instances.get(styleNumId)?.abstractId) {
      currentInstances.set(styleNumId, numId);
    }

    const values = counters.get(numId) ?? new Map<number, number>();
    const value = values.has(level) ? values.get(level)! + 1 : definition.start ?? 1;
    values.set(level, value);
    for (const deeper of values.keys()) {
      const restart = levels.get(deeper)?.restart ?? deeper;
      if (deeper > level && restart > 0 && level < restart) values.delete(deeper);
    }
    counters.set(numId, values);

    const format = definition.format ?? 'decimal';
    let marker = definition.marker;
    if (format !== 'bullet' && marker === `%${level + 1}.`) marker = undefined;
    if (format !== 'bullet' && marker != null) {
      marker = marker.replace(/%([1-9])/g, (_, index) => {
        const referenced = Number(index) - 1;
        if (referenced > level) return '';
        const referencedLevel = levels.get(referenced);
        const number = values.get(referenced) ?? referencedLevel?.start ?? 1;
        return formatWordListNumber(number, referencedLevel?.format);
      });
    }
    return { item:{ numId, level, format, value, marker }, layout:definition.layout };
  };
}

function formatWordListNumber(value: number, format: string | undefined): string {
  if ((format === 'lowerLetter' || format === 'upperLetter') && value > 0 && value <= 2600) {
    const first = format === 'lowerLetter' ? 97 : 65;
    return String.fromCharCode(first + (value - 1) % 26).repeat(Math.ceil(value / 26));
  }
  if ((format === 'lowerRoman' || format === 'upperRoman') && value > 0 && value < 4000) {
    let result = '';
    for (const [letter, amount] of wordRomanNumerals) {
      result += letter.repeat(Math.floor(value / amount));
      value %= amount;
    }
    return format === 'lowerRoman' ? result.toLowerCase() : result;
  }
  return format === 'decimalZero' ? String(value).padStart(2, '0') : String(value);
}

const wordRomanNumerals = [
  ['M', 1000], ['CM', 900], ['D', 500], ['CD', 400], ['C', 100], ['XC', 90], ['L', 50],
  ['XL', 40], ['X', 10], ['IX', 9], ['V', 5], ['IV', 4], ['I', 1]
] as const;

function wordParagraphText($: cheerio.CheerioAPI, paragraph: any): string {
  return $(paragraph).find('w\\:t,w\\:tab,w\\:br').toArray()
    .filter(element => $(element).parents('w\\:p').first().get(0) === paragraph)
    .map(element => {
      const name = String((element as any).tagName || (element as any).name || '').replace(/^.*:/u, '');
      return name === 't' ? $(element).text() : name === 'tab' ? '\t' : '\n';
    }).join('');
}

async function readWordDocumentMetadata(buffer: Buffer): Promise<{ paragraphs: WordParagraphMetadata[]; width?: number }> {
  const { default:JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const [documentSource, stylesSource, numberingSource] = await Promise.all(
    ['document', 'styles', 'numbering'].map(part => zip.file(`word/${part}.xml`)?.async('text'))
  );
  if (!documentSource) return { paragraphs:[] };
  const $document = cheerio.load(documentSource, { xmlMode:true });
  const $styles = cheerio.load(stylesSource || '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>', { xmlMode:true });
  const styles = new Map<string, WordStyleMetadata>();
  let defaultStyleId: string | undefined;
  $styles('w\\:style').each((_, element) => {
    const style = $styles(element);
    const styleId = style.attr('w:styleId') ?? style.attr('styleId');
    if (!styleId) return;
    const name = wordXmlValue(style.children('w\\:name').first()) || '';
    const heading = /^(?:heading|заголовок)\s*([1-9])$/iu.exec(name.trim());
    if (style.attr('w:type') === 'paragraph' && ['1', 'true', 'on'].includes(style.attr('w:default') ?? '')) defaultStyleId = styleId;
    const properties = style.children('w\\:pPr').first();
    const numbering = readWordNumberingReference(properties);
    if (numbering.numId != null) numbering.styleId = styleId;
    styles.set(styleId, {
      basedOn:wordXmlValue(style.children('w\\:basedOn').first()),
      numbering,
      paragraph:mergeDefined(
        heading ? { outlineLevel:Number(heading[1]) - 1 } : {},
        readWordParagraphLayout($styles, properties)
      ),
      run:readWordRunStyle($styles, style.children('w\\:rPr').first())
    });
  });
  const resolvedStyles = new Map<string, WordStyleMetadata>();
  const emptyStyle: WordStyleMetadata = { numbering:{}, paragraph:{}, run:{} };
  const resolveStyle = (styleId: string | undefined, active = new Set<string>()): WordStyleMetadata => {
    if (!styleId) return emptyStyle;
    const cached = resolvedStyles.get(styleId);
    if (cached) return cached;
    const own = styles.get(styleId);
    if (!own || active.has(styleId)) return own || emptyStyle;
    active.add(styleId);
    const parent = resolveStyle(own.basedOn, active);
    active.delete(styleId);
    const resolved = {
      basedOn:own.basedOn,
      numbering:mergeDefined(parent.numbering, own.numbering),
      paragraph:mergeDefined(parent.paragraph, own.paragraph),
      run:mergeDefined(parent.run, own.run)
    };
    resolvedStyles.set(styleId, resolved);
    return resolved;
  };
  const docDefaults = readWordRunStyle(
    $styles,
    $styles('w\\:docDefaults').first().find('w\\:rPrDefault > w\\:rPr').first()
  );
  const paragraphDefaults = readWordParagraphLayout(
    $styles,
    $styles('w\\:docDefaults').first().find('w\\:pPrDefault > w\\:pPr').first()
  );
  const readListItem = createWordListReader(numberingSource ?? '', resolveStyle);

  const widths = $document('w\\:sectPr').toArray().map(section => {
    const page = wordXmlChild($document, section, 'pgSz');
    const margins = wordXmlChild($document, section, 'pgMar');
    return (wordXmlNumber(page.attr('w:w')) ?? 0)
      - (wordXmlNumber(margins.attr('w:left')) ?? 0)
      - (wordXmlNumber(margins.attr('w:right')) ?? 0)
      - (wordXmlNumber(margins.attr('w:gutter')) ?? 0);
  }).filter(width => width > 0);

  const paragraphs = $document('w\\:p').toArray().map(paragraph => {
    const paragraphProperties = wordXmlChild($document, paragraph, 'pPr');
    const styleId = wordXmlValue(paragraphProperties.children('w\\:pStyle').first()) ?? defaultStyleId;
    const paragraphStyle = resolveStyle(styleId);
    const direct = readWordNumberingReference(paragraphProperties);
    const list = readListItem(direct, paragraphStyle.numbering, styleId);
    const inheritedLayout = mergeDefined(mergeDefined(paragraphDefaults, list?.layout ?? {}), paragraphStyle.paragraph);
    const paragraphRun = mergeDefined(docDefaults, paragraphStyle.run);
    const layout = mergeDefined(mergeDefined(inheritedLayout, paragraphRun), readWordParagraphLayout($document, paragraphProperties));
    const runs = $document(paragraph).find('w\\:r').toArray()
      .filter(run => $document(run).parents('w\\:p').first().get(0) === paragraph)
      .map(run => {
        const runProperties = wordXmlChild($document, run, 'rPr');
        const runStyleId = wordXmlValue(runProperties.children('w\\:rStyle').first());
        const inheritedRun = mergeDefined(paragraphRun, resolveStyle(runStyleId).run);
        const runStyle = mergeDefined(inheritedRun, readWordRunStyle($document, runProperties));
        return {
          text:$document(run).find('w\\:t').toArray().map(textNode => $document(textNode).text()).join(''),
          color:runStyle.color
        };
      });
    const figureId = $document(paragraph).attr('bn:figure') || '';
    const figureRole = $document(paragraph).attr('bn:role');
    return {
      text:wordParagraphText($document, paragraph),
      directNumId:direct.numId,
      list:list?.item,
      layout,
      runs,
      ...(/^\d+$/u.test(figureId) && (figureRole === 'image' || figureRole === 'caption') ? {
        figure:{
          id:figureId,
          role:figureRole as 'image' | 'caption',
          width:wordXmlNumber($document(paragraph).attr('bn:width'))
        }
      } : {})
    };
  });
  return { paragraphs, width:widths.length ? Math.max(...widths) : undefined };
}

function wordElementText(element: any): string {
  if (element?.type === 'text') return String(element.value || '');
  if (element?.type === 'tab') return '\t';
  return Array.isArray(element?.children) ? element.children.map(wordElementText).join('') : '';
}

function wordPoints(twips: number): string {
  return `${Math.round((twips / 20) * 100) / 100}pt`;
}

function wordParagraphCss(layout: WordParagraphLayout): string {
  const declarations: string[] = [];
  const alignment = { both:'justify', distribute:'justify' }[layout.alignment || ''] || layout.alignment;
  if (['left', 'right', 'center', 'justify'].includes(alignment || '')) declarations.push(`text-align:${alignment}`);
  if (layout.start) declarations.push(`margin-left:${wordPoints(layout.start)}`);
  if (layout.end) declarations.push(`margin-right:${wordPoints(layout.end)}`);
  if (layout.hanging) declarations.push(`text-indent:${wordPoints(-layout.hanging)}`);
  else if (layout.firstLine) declarations.push(`text-indent:${wordPoints(layout.firstLine)}`);
  if (layout.before != null) declarations.push(`margin-top:${wordPoints(layout.before)}`);
  if (layout.after != null) declarations.push(`margin-bottom:${wordPoints(layout.after)}`);
  if (layout.line && layout.line > 0) {
    if (layout.lineRule === 'exact') declarations.push(`line-height:${wordPoints(layout.line)}`);
    else if (layout.lineRule === 'atLeast') declarations.push(`line-height:max(1.2em,${wordPoints(layout.line)})`);
    else declarations.push(`line-height:${Math.round(layout.line / 240 * 1000) / 1000}`);
  }
  if (layout.fontFamily) declarations.push(`font-family:${layout.fontFamily}`);
  if (layout.fontSize) declarations.push(`font-size:${layout.fontSize}pt`);
  if (layout.bold != null) declarations.push(`font-weight:${layout.bold ? 700 : 400}`);
  return declarations.join(';');
}

function wordHeadingTarget(outlineLevel: number | undefined): string {
  if (outlineLevel == null || !Number.isInteger(outlineLevel) || outlineLevel < 0 || outlineLevel > 8) return 'p';
  const level = outlineLevel + 1;
  return level <= 6 ? `h${level}` : `p[role='heading'][aria-level='${level}']`;
}

function createWordDocumentTransform(metadata: WordParagraphMetadata[], styleMap: string[]): (document: any) => any {
  let paragraphIndex = 0;
  const styleRules = new Map<string, string>();
  const ensureRule = (key: string, rule: string): string => {
    const existing = styleRules.get(key);
    if (existing) return existing;
    const styleId = `BibleNoteWord${styleRules.size + 1}`;
    styleRules.set(key, styleId);
    styleMap.push(rule.replace('{styleId}', styleId));
    return styleId;
  };
  const transformParagraphChildren = (element: any, paragraph: WordParagraphMetadata): any[] => {
    let runIndex = 0;
    const visit = (child: any): any => {
      if (child?.type === 'run') {
        const runText = wordElementText(child);
        let matchIndex = paragraph.runs.findIndex((run, index) => index >= runIndex && index < runIndex + 8 && run.text === runText);
        if (matchIndex < 0) matchIndex = runIndex;
        const sourceRun = paragraph.runs[matchIndex];
        runIndex = Math.min(paragraph.runs.length, matchIndex + 1);
        const transformed = Array.isArray(child.children)
          ? { ...child, children:child.children.map(visit) }
          : child;
        if (!sourceRun?.color) return transformed;
        const styleId = ensureRule(
          `color:${sourceRun.color}`,
          `r.{styleId} => span[style='color:#${sourceRun.color}']`
        );
        return { ...transformed, styleId };
      }
      return Array.isArray(child?.children) ? { ...child, children:child.children.map(visit) } : child;
    };
    return (element.children || []).map(visit);
  };
  const visit = (element: any): any => {
    if (element?.type === 'paragraph') {
      const elementText = wordElementText(element).replace(/\s+/gu, ' ').trim();
      let matchingIndex = paragraphIndex;
      while (matchingIndex < metadata.length && metadata[matchingIndex].text.replace(/\s+/gu, ' ').trim() !== elementText) {
        matchingIndex += 1;
      }
      if (matchingIndex === metadata.length) matchingIndex = paragraphIndex;
      const paragraph = metadata[matchingIndex] || { text:'', layout:{}, runs:[] };
      paragraphIndex = Math.min(metadata.length, matchingIndex + 1);
      const transformed = { ...element, children:transformParagraphChildren(element, paragraph) };
      const css = wordParagraphCss(paragraph.layout);
      const target = wordHeadingTarget(paragraph.layout.outlineLevel);
      if (paragraph.figure) {
        const { id, role, width } = paragraph.figure;
        const styleId = ensureRule(
          `figure:${id}:${role}:${css}`,
          `p.{styleId} => p[data-bn-word-figure='${id}'][data-bn-word-role='${role}']`
            + (width ? `[data-bn-word-width='${width}']` : '')
            + `[style='${css};text-indent:0;text-align:center']:fresh`
        );
        return { ...transformed, numbering:null, styleId };
      }
      if (target !== 'p') {
        const styleId = ensureRule(
          `outline:${target}:${css}`,
          `p.{styleId} => ${target}${css ? `[style='${css}']` : ''}:fresh`
        );
        return { ...transformed, styleId };
      }
      if (paragraph.list || paragraph.directNumId === '0') {
        const styleId = ensureRule(
          `list:${matchingIndex}`,
          `p.{styleId} => p[data-bn-word-item='${matchingIndex}']${css ? `[style='${css}']` : ''}:fresh`
        );
        return { ...transformed, numbering:null, styleId };
      }
      if (element.numbering) return transformed;
      if (!css && paragraph.layout.outlineLevel == null) return transformed;
      const styleId = ensureRule(
        `paragraph:${target}:${css}`,
        `p.{styleId} => ${target}[style='${css}']:fresh`
      );
      return { ...transformed, styleId };
    }
    return Array.isArray(element?.children) ? { ...element, children:element.children.map(visit) } : element;
  };
  return visit;
}

const wordOrderedListStyles = new Map([
  ['decimalZero', 'decimal-leading-zero'], ['lowerLetter', 'lower-alpha'], ['upperLetter', 'upper-alpha'],
  ['lowerRoman', 'lower-roman'], ['upperRoman', 'upper-roman'], ['none', 'none']
]);

const wordBulletStyles = new Map([
  ['•', 'disc'], ['\uf0b7', 'disc'], ['o', 'circle'], ['○', 'circle'], ['▪', 'square'], ['\uf0a7', 'square']
]);

function renderWordLists($: cheerio.CheerioAPI, metadata: WordParagraphMetadata[]): void {
  const parents = $('p[data-bn-word-item]').parent().toArray();
  for (const parent of parents) {
    const stack: Array<{
      list: cheerio.Cheerio<any>; lastItem: cheerio.Cheerio<any>; numId: string; level: number; start?: number;
    }> = [];
    for (const element of $(parent).children().toArray()) {
      const paragraph = $(element);
      const index = paragraph.attr('data-bn-word-item');
      const source = index == null ? undefined : metadata[Number(index)];
      paragraph.removeAttr('data-bn-word-item');
      const item = source?.list;
      const start = source?.layout.start;
      if (!item || !source) {
        const continuation = source?.directNumId === '0' && start != null
          ? stack.findIndex(entry => entry.start != null && Math.abs(entry.start - start) <= 20)
          : -1;
        if (continuation >= 0) {
          stack.splice(continuation + 1);
          paragraph.addClass('bn-word-list-continuation');
          paragraph.attr('style', wordParagraphCss({ ...source?.layout, start:undefined, firstLine:undefined, hanging:undefined }));
          stack[continuation].lastItem.append(paragraph);
        } else {
          stack.length = 0;
        }
        continue;
      }

      // Some Word styles place separate single-level lists at deeper indents.
      // Within a numbering instance, explicit levels take precedence over indentation.
      let depth = stack.length;
      while (depth > 0) {
        const previous = stack[depth - 1];
        const belongsInside = previous.numId === item.numId ? item.level > previous.level
          : start != null && previous.start != null && start > previous.start + 20;
        if (belongsInside) break;
        depth -= 1;
      }
      stack.splice(depth + 1);

      const ordered = item.format !== 'bullet';
      let entry = stack[depth];
      const listItem = $('<li>').append(paragraph.contents());
      const css = wordParagraphCss({ ...source.layout, start:undefined, firstLine:undefined, hanging:undefined });
      if (css) listItem.attr('style', css);
      if (ordered) listItem.attr('value', String(item.value));
      const bulletStyle = wordBulletStyles.get(item.marker ?? '');
      if (item.marker != null && (ordered || !bulletStyle)) {
        const marker = !ordered && /[\uE000-\uF8FF]/u.test(item.marker) ? '•' : item.marker;
        listItem.attr('data-bn-word-marker', marker);
      }

      if (!entry || entry.numId !== item.numId || entry.level !== item.level) {
        const list = $(ordered ? '<ol>' : '<ul>').attr('data-bn-word-list', 'true');
        const listStyle = ordered ? wordOrderedListStyles.get(item.format) ?? 'decimal' : bulletStyle ?? 'disc';
        const parentEntry = stack[depth - 1];
        const indentation = start == null ? '' : `;padding-inline-start:${wordPoints(Math.max(0, start - (parentEntry?.start ?? 0)))}`;
        list.attr('style', `list-style-type:${listStyle}${indentation}`);
        if (ordered && item.value !== 1) list.attr('start', String(item.value));
        if (parentEntry) parentEntry.lastItem.append(list);
        else paragraph.before(list);
        entry = { list, lastItem:listItem, numId:item.numId, level:item.level, start };
        stack[depth] = entry;
      }
      entry.list.append(listItem);
      entry.lastItem = listItem;
      paragraph.remove();
    }
  }
}

function addWordDocumentStyles(html: string, metadata: Awaited<ReturnType<typeof readWordDocumentMetadata>>): string {
  const $ = cheerio.load(html);
  renderWordLists($, metadata.paragraphs);
  $('body').addClass('bn-word-document');
  if (metadata.width) $('body').attr('style', `--bn-word-text-width:${wordPoints(metadata.width)}`);
  $('p[data-bn-word-role="image"]').each((_, element) => {
    const paragraph = $(element);
    const id = paragraph.attr('data-bn-word-figure');
    const width = wordXmlNumber(paragraph.attr('data-bn-word-width'));
    const figure = $('<figure class="bn-word-figure"></figure>');
    if (width) figure.attr('style', `width:${width}pt`);
    paragraph.before(figure);
    let next = paragraph.next();
    figure.append(paragraph);
    const caption = $('<figcaption></figcaption>');
    while (next.attr('data-bn-word-figure') === id && next.attr('data-bn-word-role') === 'caption') {
      const current = next;
      next = next.next();
      caption.append(current);
    }
    if (caption.children().length) figure.append(caption);
  });
  $('[data-bn-word-figure]').removeAttr('data-bn-word-figure data-bn-word-role data-bn-word-width');
  $('head').append(`<style data-biblenote-word>
    .bn-word-document{box-sizing:border-box;--bn-word-padding:clamp(12px,3vw,32px);max-width:calc(var(--bn-word-text-width,100%) + 2 * var(--bn-word-padding));margin:0 auto;padding:12px var(--bn-word-padding) 28px}
    [data-bn-word-list]{margin-block:0}
    [data-bn-word-marker]::marker{content:attr(data-bn-word-marker) "  "}
    .bn-word-list-continuation{margin:.35em 0 .7em}
  </style>`);
  $('style[data-biblenote-word]').append('.bn-word-figure{margin:1em auto;max-width:100%;break-inside:avoid}.bn-word-figure>p{margin:0}.bn-word-figure img{display:block;max-width:100%;height:auto;margin:auto}.bn-word-figure figcaption p{margin:.35em 0 0}');
  return $.html();
}

async function convertWordDocument(docxPath: string, title: string): Promise<{ html: string; messages: Array<{ message: string }> }> {
  const [{ default:mammoth }, { normalizeWordFigures }] = await Promise.all([
    import('mammoth'), import('./word-figures.js')
  ]);
  const buffer = await normalizeWordFigures(await fs.readFile(docxPath));
  const metadata = await readWordDocumentMetadata(buffer);
  const styleMap: string[] = [];
  const result = await mammoth.convertToHtml(
    { buffer },
    { styleMap, transformDocument:createWordDocumentTransform(metadata.paragraphs, styleMap) }
  );
  return {
    html:addWordDocumentStyles(safeDocumentHtml(result.value, title), metadata),
    messages:result.messages
  };
}

type TextTreeNode = { text?: string; children: TextTreeNode[] };

function plainTextToHtml(text: string, title: string): string {
  const root: TextTreeNode = { children: [] };
  const parents: TextTreeNode[] = [root];
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!rawLine.trim()) continue;
    const indentation = rawLine.match(/^[\t ]*/)?.[0] ?? '';
    const level = Math.min(20, (indentation.match(/\t/g)?.length ?? 0) + Math.floor(indentation.replace(/\t/g, '').length / 2));
    const content = rawLine.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '');
    const node: TextTreeNode = { text:content, children:[] };
    const parentLevel = Math.min(level, parents.length - 1);
    const parent = parents[parentLevel] ?? root;
    parent.children.push(node);
    parents.splice(parentLevel + 1);
    parents.push(node);
  }

  const renderChildren = (nodes: TextTreeNode[]): string => nodes.length === 0
    ? ''
    : `<ul>${nodes.map(node => `<li><p>${escapeHtml(node.text ?? '')}</p>${renderChildren(node.children)}</li>`).join('')}</ul>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>${renderChildren(root.children)}</body></html>`;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function pdfLines(items: PdfTextItem[]): PdfLine[] {
  const lines: PdfLine[] = [];
  for (const item of items) {
    const text = repairPdfTextEncoding(item.str.replace(/\s+/g, ' ').trim());
    if (!text) continue;
    const x = Number(item.transform[4]) || 0;
    const y = Number(item.transform[5]) || 0;
    const height = Math.max(1, Math.abs(Number(item.height) || Number(item.transform[3]) || 0));
    const tolerance = Math.max(2, height * 0.35);
    let line = lines.find(candidate => Math.abs(candidate.y - y) <= Math.max(tolerance, candidate.height * 0.35));
    if (!line) {
      line = { y, height, items:[] };
      lines.push(line);
    }
    line.height = Math.max(line.height, height);
    line.items.push({ x, width:Math.max(0, Number(item.width) || 0), text });
  }
  return lines.sort((left, right) => right.y - left.y);
}

function pdfLineText(line: PdfLine): string {
  const items = [...line.items].sort((left, right) => left.x - right.x);
  let result = '';
  let previousEnd: number | undefined;
  for (const item of items) {
    const averageCharacterWidth = item.width > 0 && item.text.length > 0
      ? item.width / item.text.length
      : line.height * 0.45;
    const gap = previousEnd == null ? 0 : item.x - previousEnd;
    const startsWithClosingPunctuation = /^[,.;:!?…)\]}]/u.test(item.text);
    if (result && previousEnd != null
      && gap > Math.max(0.25, averageCharacterWidth * 0.12)
      && !startsWithClosingPunctuation) result += ' ';
    result += item.text;
    previousEnd = item.x + item.width;
  }
  return repairPdfTextEncoding(result.trim());
}

function pdfLineBounds(line: PdfLine): { start:number; end:number } {
  return {
    start:Math.min(...line.items.map(item => item.x)),
    end:Math.max(...line.items.map(item => item.x + item.width))
  };
}

function pdfLineCentralGap(line: PdfLine, pageWidth: number, split?: number): { start:number; end:number } | undefined {
  const items = [...line.items].sort((left, right) => left.x - right.x);
  const characterWidths = items
    .filter(item => item.width > 0 && item.text.length > 0)
    .map(item => item.width / item.text.length);
  const minimumGap = Math.max(pageWidth * 0.018, line.height * 1.15, median(characterWidths) * 2.5);
  let best: { start:number; end:number } | undefined;
  for (let index = 1; index < items.length; index++) {
    const start = items[index - 1].x + items[index - 1].width;
    const end = items[index].x;
    if (end - start < minimumGap) continue;
    if (split == null) {
      if (start > pageWidth * 0.62 || end < pageWidth * 0.38) continue;
    } else if (!(start < split && split < end)) {
      continue;
    }
    if (!best || end - start > best.end - best.start) best = { start, end };
  }
  return best;
}

function pdfReadingOrderLines(lines: PdfLine[], pageWidth: number): PdfLine[] {
  const centralGaps = lines
    .map(line => pdfLineCentralGap(line, pageWidth))
    .filter((gap): gap is { start:number; end:number } => Boolean(gap));
  if (centralGaps.length < 2) return lines;

  const split = median(centralGaps.map(gap => (gap.start + gap.end) / 2));
  const edgeTolerance = pageWidth * 0.005;
  const classified = lines.map(line => {
    const gap = pdfLineCentralGap(line, pageWidth, split);
    if (gap) {
      const leftItems = line.items.filter(item => item.x + item.width <= gap.start + 0.5);
      const rightItems = line.items.filter(item => item.x >= gap.end - 0.5);
      if (leftItems.length > 0 && rightItems.length > 0) {
        return [
          { column:'left' as const, line:{ ...line, items:leftItems } },
          { column:'right' as const, line:{ ...line, items:rightItems } }
        ];
      }
    }

    const bounds = pdfLineBounds(line);
    if (bounds.end < split - edgeTolerance) return [{ column:'left' as const, line }];
    if (bounds.start > split + edgeTolerance) return [{ column:'right' as const, line }];
    return [{ column:'full' as const, line }];
  });

  const result: PdfLine[] = [];
  let block: Array<{ column:'left' | 'right'; line:PdfLine }> = [];
  const flushBlock = () => {
    if (block.length === 0) return;
    const hasLeft = block.some(entry => entry.column === 'left');
    const hasRight = block.some(entry => entry.column === 'right');
    if (hasLeft && hasRight) {
      result.push(
        ...block.filter(entry => entry.column === 'left').map(entry => entry.line).sort((left, right) => right.y - left.y),
        ...block.filter(entry => entry.column === 'right').map(entry => entry.line).sort((left, right) => right.y - left.y)
      );
    } else {
      result.push(...block.map(entry => entry.line).sort((left, right) => right.y - left.y));
    }
    block = [];
  };

  for (const entries of classified) {
    const full = entries.find(entry => entry.column === 'full');
    if (full) {
      flushBlock();
      result.push(full.line);
    } else {
      block.push(...entries as Array<{ column:'left' | 'right'; line:PdfLine }>);
    }
  }
  flushBlock();
  return result;
}

function pdfParagraphs(lines: PdfLine[]): string[] {
  if (lines.length === 0) return [];
  const typicalHeight = Math.max(1, median(lines.map(line => line.height)));
  const paragraphIndent = Math.max(3, typicalHeight * 0.55);
  const paragraphs: string[] = [];
  let current = '';
  let previous: PdfLine | undefined;
  for (const line of lines) {
    const text = pdfLineText(line);
    if (!text) continue;
    const verticalGap = previous ? previous.y - line.y : 0;
    const indentation = previous
      ? pdfLineBounds(line).start - pdfLineBounds(previous).start
      : 0;
    const beginsParagraph = Boolean(previous && (
      verticalGap > Math.max(6, typicalHeight * 1.55)
      || line.y - previous.y > Math.max(6, typicalHeight * 1.55)
      || indentation > paragraphIndent
    ));
    if (beginsParagraph && current) {
      paragraphs.push(current.trim());
      current = '';
    }
    if (current && !current.endsWith('-')) {
      current += ' ';
    } else if (current.endsWith('-') && !(/\d-$/.test(current) && /^\d/.test(text))) {
      current = current.slice(0, -1);
    }
    current += text;
    previous = line;
  }
  if (current.trim()) paragraphs.push(current.trim());
  return paragraphs;
}

async function extractPdf(filePath: string, title: string): Promise<FolderExtractionResult> {
  const bytes = new Uint8Array(await fs.readFile(filePath));
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = getDocument({ data:bytes, isEvalSupported:false, useSystemFonts:true });
  const warnings: string[] = [];
  try {
    const document = await loadingTask.promise;
    const pages: string[][] = [];
    let extractedCharacters = 0;
    let pagesWithText = 0;
    let lineCount = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const textItems: PdfTextItem[] = content.items
        .filter(item => 'str' in item)
        .map(item => {
          const textItem = item as Extract<typeof item, { str: string }>;
          return {
            str:textItem.str,
            transform:[...textItem.transform],
            width:textItem.width,
            height:textItem.height
          };
        });
      const pageWidth = page.getViewport({ scale:1 }).width;
      const lines = pdfReadingOrderLines(pdfLines(textItems), pageWidth);
      const paragraphs = pdfParagraphs(lines);
      const pageCharacters = paragraphs.join(' ').length;
      if (pageCharacters > 0) pagesWithText += 1;
      extractedCharacters += pageCharacters;
      lineCount += lines.length;
      pages.push(paragraphs);
      page.cleanup();
    }

    const minimumUsefulCharacters = Math.max(8, document.numPages * 5);
    let quality: FolderExtractionQuality;
    let qualityMessage: string;
    if (extractedCharacters < minimumUsefulCharacters) {
      quality = 'requires_ocr';
      qualityMessage = 'В PDF практически нет текстового слоя. Для содержимого страниц потребуется OCR.';
      warnings.push('OCR не выполнялся. В кэш добавлен только найденный текстовый слой.');
    } else {
      const textPageRatio = pagesWithText / Math.max(1, document.numPages);
      const averageCharactersPerLine = extractedCharacters / Math.max(1, lineCount);
      if (textPageRatio >= 0.8 && averageCharactersPerLine >= 8) {
        quality = 'textual';
        qualityMessage = 'PDF содержит устойчивый текстовый слой; абзацы восстановлены по строкам и интервалам.';
      } else {
        quality = 'heuristic';
        qualityMessage = 'Текст извлечён, но порядок и границы абзацев восстановлены эвристически.';
      }
    }

    const body = pages.map((paragraphs, index) => [
      `<section data-pdf-page="${index + 1}">`,
      `<h2>Страница ${index + 1}</h2>`,
      ...paragraphs.map(paragraph => `<p>${escapeHtml(paragraph)}</p>`),
      '</section>'
    ].join('')).join('');
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>${body}</body></html>`;
    return { format:'pdf', html, text:htmlToText(html), quality, qualityMessage, warnings };
  } finally {
    await loadingTask.destroy();
  }
}

export async function extractFolderFile(filePath: string, options: FolderExtractionOptions = {}): Promise<FolderExtractionResult> {
  const extension = path.extname(filePath).toLowerCase();
  if (!folderSourceExtensions.has(extension)) throw new Error(`Unsupported folder source file: ${extension || filePath}`);
  const title = path.basename(filePath, extension);
  if (extension === '.pdf') return extractPdf(filePath, title);

  if (extension === '.doc' || extension === '.docx') {
    let docxPath = filePath;
    let temporaryDirectory: string | undefined;
    try {
      if (extension === '.doc') {
        temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'biblenote-word-doc-'));
        docxPath = path.join(temporaryDirectory, `${path.basename(filePath, extension)}.docx`);
        await (options.legacyDocConverter ?? convertLegacyDocWithWordCom)(filePath, docxPath);
      }
      const result = await convertWordDocument(docxPath, title);
      const html = result.html;
      return {
        format:extension === '.doc' ? 'doc' : 'docx',
        html,
        text:htmlToText(html),
        quality:'textual',
        qualityMessage:extension === '.doc'
          ? 'DOC преобразован через Microsoft Word COM в DOCX, затем структура преобразована в HTML.'
          : 'Структура DOCX преобразована в HTML: абзацы, заголовки, списки и таблицы.',
        warnings:result.messages.map(message => message.message)
      };
    } finally {
      if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive:true, force:true });
    }
  }

  const source = await fs.readFile(filePath, 'utf8');
  if (extension === '.txt') {
    const html = plainTextToHtml(source, title);
    return {
      format:'text',
      html,
      text:htmlToText(html),
      quality:'textual',
      qualityMessage:'Текстовые строки преобразованы в абзацы; отступы сохранены как вложенность.',
      warnings:[]
    };
  }

  const html = safeDocumentHtml(source, title);
  return {
    format:'html',
    html,
    text:htmlToText(html),
    quality:'textual',
    qualityMessage:'Использована исходная HTML-структура документа.',
    warnings:[]
  };
}

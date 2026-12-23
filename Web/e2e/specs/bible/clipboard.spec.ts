import { execFileSync } from 'node:child_process';
import { test, expect } from '../../fixtures/app.fixture.js';
import type { Page } from '@playwright/test';

async function copySelection(page:Page, start:string, end = start, startOffset = 0, endOffset?:number, backward = false) {
  return page.evaluate(({ start, end, startOffset, endOffset, backward }) => {
    const first = document.querySelector(start)!;
    const last = document.querySelector(end)!;
    const range = document.createRange();
    range.setStart(first.firstChild!, startOffset);
    range.setEnd(last.lastChild!, endOffset ?? last.lastChild!.textContent!.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    if (backward) {
      selection.collapse(range.endContainer, range.endOffset);
      selection.extend(range.startContainer, range.startOffset);
    }
    const data = new DataTransfer();
    const event = new ClipboardEvent('copy', { bubbles:true, cancelable:true, clipboardData:data });
    first.dispatchEvent(event);
    return { handled:event.defaultPrevented, text:data.getData('text/plain'), html:data.getData('text/html') };
  }, { start, end, startOffset, endOffset, backward });
}

test('@bible copying a partial verse writes a citation and no local SourceURL to the native clipboard', async ({ app, appPage:page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${app.baseUrl}/bible/rst/43/1`);
  const text = page.locator('#bible-verse-1-1 .bible-reader-verse-text');
  await expect(text).toBeVisible();
  const copied = await copySelection(page, '#bible-verse-1-1 .bible-reader-verse-text', undefined, 2, 15);
  expect(copied.text).toBe('начале было С\n\n(Ин 1:1)');
  expect(copied.html).toContain('<p><em>(Ин 1:1)</em></p>');
  await page.keyboard.press('Control+c');
  const clipboard = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    return {
      text:await (await item.getType('text/plain')).text(),
      html:await (await item.getType('text/html')).text()
    };
  });
  expect(clipboard.text.replace(/\r\n/g, '\n')).toBe(copied.text);
  expect(clipboard.html).toContain('<em>(Ин 1:1)</em>');
  expect(clipboard.html).not.toMatch(/Источник|Русский синодальный/);
  expect(clipboard.html).not.toContain('127.0.0.1');
  // Headless Chromium uses an in-memory clipboard. Opt in with --headed to
  // inspect Windows' CF_HTML header as well as the browser clipboard contents.
  if (process.platform === 'win32' && process.env.BIBLENOTE_TEST_NATIVE_CLIPBOARD === '1') {
    const nativeHtml = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [System.Windows.Forms.Clipboard]::GetData('HTML Format')"
    ], { encoding:'utf8', windowsHide:true });
    expect(nativeHtml).toContain('StartFragment:');
    expect(nativeHtml).not.toMatch(/SourceURL:/i);
  }
});

test('@bible copying multiple verses cites the selected range and leaves other text alone', async ({ app, appPage:page }) => {
  await page.goto(`${app.baseUrl}/bible/rst/43/1`);
  await expect(page.locator('#bible-verse-1-3')).toBeVisible();
  const copied = await copySelection(page, '#bible-verse-1-1 .bible-reader-verse-text', '#bible-verse-1-3 .bible-reader-verse-text');
  const selection = await page.evaluate(() => window.getSelection()!.toString());
  expect(selection).toContain('Оно было в начале у Бога.');
  expect(selection).not.toContain('⇄');
  expect(copied.text).toContain('(Ин 1:1–3)');
  expect(copied.html).toContain('<em>(Ин 1:1–3)</em>');
  expect(copied.text).toContain('знак < не должен');
  expect(copied.html).toContain('знак &lt; не должен');
  expect(copied.html).not.toMatch(/button|data-|127\.0\.0\.1/);
  expect((await copySelection(page, '#content h2')).handled).toBe(false);
});

test('@bible copying from the verse popup cites the actual selected verse', async ({ app, appPage:page }) => {
  await page.goto(`${app.baseUrl}/?bibleVersePopup=1&openBibleRef=${encodeURIComponent('bnVerse:rst/43 3:16;Ин 3:16')}`);
  await expect(page.locator('.bible-context-text').first()).toContainText('В начале было Слово');
  const translation = page.locator('#bibleTextMeta');
  await expect(translation).toHaveText('Русский синодальный');
  const titleBounds = (await page.locator('#bibleTextTitle').boundingBox())!;
  const translationBounds = (await translation.boundingBox())!;
  expect(translationBounds.x).toBeGreaterThan(titleBounds.x + titleBounds.width);
  expect(translationBounds.y).toBeLessThan(titleBounds.y + titleBounds.height);
  await expect(page.locator('.bible-context-line > .bible-reader-verse-number')).toHaveText(['3:1', '3:2', '3:3']);
  const copied = await copySelection(page, '.bible-context-text');
  expect(copied.text).toBe('В начале было Слово, и Слово было у Бога.\n\n(Ин 3:1)');

  const firstText = '.bible-context-line:nth-child(1) .bible-context-text';
  const lastText = '.bible-context-line:nth-child(3) .bible-context-text';
  const [first, last] = await Promise.all([page.locator(firstText).boundingBox(), page.locator(lastText).boundingBox()]);
  expect(first!.x).toBeCloseTo(last!.x, 0);
  const range = await copySelection(page, firstText, lastText);
  const selection = await page.evaluate(() => window.getSelection()!.toString());
  expect(selection).toContain('Оно было в начале у Бога.');
  expect(selection).not.toMatch(/3:[123]/);
  expect(range.text).toContain('(Ин 3:1–3)');
  expect(range.text).not.toMatch(/3:[123] [А-ЯЁ]/);
});

test('@bible copying a mapped translation uses its own translation and coordinates', async ({ app, appPage:page }) => {
  await page.evaluate(() => localStorage.setItem('biblenote.reader.translationModules', '["rst","kjv"]'));
  await page.route('**/api/bible/parallel-text?**', route => route.fulfill({ json:{
    module:'kjv', moduleName:'King James Version', rows:[{
      baseChapter:1, baseVerse:1, verses:[{ chapter:2, verse:7, text:'Translated verse.', richText:{
        decorations:[{ startOffset:0, endOffset:10, kind:'italic' }],
        footnotes:[{ offset:10, marker:'[1]', text:'Footnote omitted from copied verse.' }]
      } }]
    }]
  } }));
  await page.goto(`${app.baseUrl}/bible/rst/43/1`);
  const selector = '#bible-verse-1-1 .bible-reader-translation-cell:not(.primary) .bible-reader-translation-fragment > span:last-of-type';
  await expect(page.locator(selector)).toContainText('Translated verse.');
  const copied = await copySelection(page, selector);
  expect(copied.text).toBe('Translated verse.\n\n(Ин 2:7)');
  expect(copied.html).toContain('<em>(Ин 2:7)</em>');
  expect(copied.html).toContain('font-style: italic');
  expect(copied.html).not.toMatch(/button|data-|Footnote/);
  await page.locator('#bible-verse-1-1 .bible-reader-translations-action').click();
  const dialogText = '#bibleVerseTranslationsDialog [data-module="kjv"] .bible-verse-translations-text';
  await expect(page.locator(dialogText)).toContainText('Translated verse.');
  const dialogCopy = await copySelection(page, dialogText);
  expect(dialogCopy.text).toBe(copied.text);
});

for (const module of ['rst', 'kjv']) for (const backward of [false, true]) {
  test(`@bible multiple verses copy only the starting translation (${module}, backward=${backward})`, async ({ app, appPage:page }) => {
    await page.evaluate(() => localStorage.setItem('biblenote.reader.translationModules', '["rst","kjv"]'));
    await page.goto(`${app.baseUrl}/bible/rst/43/1`);
    const cell = `.bible-reader-translation-cell[data-translation-module="${module}"] [data-bible-copy]`;
    await expect(page.locator(`#bible-verse-1-3 ${cell}`)).toBeVisible();
    const texts = await page.locator(cell).allTextContents();
    const copied = await copySelection(page, `#bible-verse-1-1 ${cell}`, `#bible-verse-1-3 ${cell}`, 2, 12, backward);
    expect(copied.text).toBe([texts[0].slice(2), texts[1], texts[2].slice(0, 12)].join('\n') + '\n\n(Ин 1:1–3)');
    expect(copied.html).toContain('<em>(Ин 1:1–3)</em>');
    expect(copied.html).not.toMatch(/button|data-|Источник|King James|Русский синодальный/);
  });
}

for (const module of ['rst', 'kjv']) {
  test(`@bible dragging across rows excludes other translations (${module})`, async ({ app, appPage:page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(() => localStorage.setItem('biblenote.reader.translationModules', '["rst","kjv"]'));
    await page.goto(`${app.baseUrl}/bible/rst/43/1`);
    const cell = `.bible-reader-translation-cell[data-translation-module="${module}"]`;
    const first = page.locator(`#bible-verse-1-1 ${cell} [data-bible-copy]`);
    const last = page.locator(`#bible-verse-1-3 ${cell} [data-bible-copy]`);
    await expect(last).toBeVisible();
    const start = (await first.boundingBox())!;
    const end = (await last.boundingBox())!;
    await page.mouse.move(start.x + 1, start.y + 8);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width - 1, end.y + end.height - 5, { steps:15 });
    await page.mouse.up();
    const otherModule = module === 'rst' ? 'kjv' : 'rst';
    expect(await page.locator(`.bible-reader-translation-cell[data-translation-module="${otherModule}"]`).first()
      .evaluate(element => getComputedStyle(element).userSelect)).toBe('none');
    await page.keyboard.press('Control+c');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const ownTexts = await page.locator(`${cell} [data-bible-copy]`).allTextContents();
    expect(copied.replace(/\r\n/g, '\n')).toBe(ownTexts.join('\n') + '\n\n(Ин 1:1–3)');
    // Starting in another column re-enables it for the next selection.
    await page.locator(`#bible-verse-1-1 .bible-reader-translation-cell[data-translation-module="${otherModule}"]`).click();
    await expect(page.locator(`${cell}`).first()).toHaveClass(/bible-translation-unselectable/);
  });
}

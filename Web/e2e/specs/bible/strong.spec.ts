import { test, expect } from '../../fixtures/app.fixture.js';
import type { Page } from '@playwright/test';

const verseText = 'В начале было Слово, и Слово было у Бога.';

async function taggedChapter(page: Page) {
  await page.route('**/api/bible/text?**', async route => {
    const response = await route.fetch();
    const body = await response.json();
    const start = verseText.indexOf('Слово');
    const god = verseText.indexOf('Бога');
    body.verses = [{ chapter:2, verse:1, text:verseText, richText:{
      text:verseText,
      strongNumbers:[
        { startOffset:start, endOffset:start + 5, numbers:['G3056', 'G3588'] },
        { startOffset:god, endOffset:god + 4, numbers:['G2316'] }
      ],
      decorations:[{ startOffset:start, endOffset:start + 5, kind:'italic' }],
      footnotes:[{ offset:verseText.length, marker:'[a]', text:'Тестовая сноска' }]
    } }];
    await route.fulfill({ response, json:body });
  });
}

for (const comparisonHasNumbers of [false, true]) {
  test(`@bible hides Strong for an unmarked primary translation (marked comparison: ${comparisonHasNumbers})`, async ({ app, appPage: page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('biblenote.strong.enabled', '1');
      localStorage.setItem('biblenote.reader.translationModules', JSON.stringify(['rst', 'kjv']));
    });
    await page.route('**/api/bible/parallel-text?**', route => route.fulfill({ json:{
      baseModule:'rst', module:'kjv', rows:[{ baseChapter:2, baseVerse:1, verses:[{
        chapter:2, verse:1, text:verseText,
        richText:{ strongNumbers:comparisonHasNumbers ? [{ startOffset:14, endOffset:19, numbers:['G3056'] }] : [] }
      }] }]
    } }));
    await page.goto(`${app.baseUrl}/bible/rst/43/2`);
    await expect(page.locator('.bible-reader-translation-heading')).toHaveCount(2);
    await expect(page.getByRole('button', { name:'Стронг', exact:true })).toHaveCount(0);
    await expect(page.locator('.bible-strong-panel')).toHaveCount(0);
    await expect(page.locator('.bible-strong-word-link')).toHaveCount(0);
    await expect(page.locator('.bible-reader-page')).not.toHaveClass(/strong-mode/);
  });
}

test('@bible shows Strong for a marked module even in an unmarked chapter and hides it after switching modules', async ({ app, appPage: page }) => {
  await page.addInitScript(() => localStorage.setItem('biblenote.strong.enabled', '1'));
  await page.route('**/api/bible/text?**', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.hasStrongNumbers = new URL(route.request().url()).searchParams.get('module') === 'rst';
    await route.fulfill({ response, json:body });
  });
  await page.goto(`${app.baseUrl}/bible/rst-strong/43/2`);
  await expect(page).toHaveURL(/\/bible\/rst\/43\/2$/);
  await expect(page.getByRole('button', { name:'Стронг', exact:true })).toBeVisible();
  const panel = page.getByRole('complementary', { name:'Словарь Стронга' });
  await expect(panel).toContainText('В этой главе нет слов с разметкой Стронга.');
  const picker = page.locator('.bible-reader-panel');
  if (await picker.getAttribute('open') === null) await page.locator('#bibleReaderSummary').click();
  await page.locator('#bibleReaderModule').selectOption('kjv');
  await expect(page).toHaveURL(/\/bible\/kjv\/43\/2$/);
  await expect(page.getByRole('button', { name:'Стронг', exact:true })).toHaveCount(0);
  await expect(page.locator('.bible-strong-panel')).toHaveCount(0);
  await expect(page.locator('.bible-reader-page')).not.toHaveClass(/strong-mode/);
  await page.locator('#bibleReaderModule').selectOption('rst');
  await expect(page).toHaveURL(/\/bible\/rst\/43\/2$/);
  await expect(page.getByRole('complementary', { name:'Словарь Стронга' })).toBeVisible();
});

test('@bible Strong opens the clicked word, handles multiple numbers, history and preserves verse text', async ({ app, appPage: page }) => {
  await taggedChapter(page);
  await page.goto(`${app.baseUrl}/bible/rst/43/2`);
  const text = page.locator('#bible-verse-2-1 .bible-reader-verse-text');
  await expect(text).toHaveText(verseText);
  await expect(page.locator('.bible-strong-word-link')).toHaveCount(0);
  const toggle = page.getByRole('button', { name:'Стронг', exact:true });
  await expect(toggle).toHaveText('');
  await expect(toggle.locator('svg')).toBeVisible();
  await expect(toggle).toHaveAttribute('title', 'Словарь Стронга по нажатию на слово');
  await toggle.click();
  const panel = page.getByRole('complementary', { name:'Словарь Стронга' });
  await expect(panel).toBeVisible();
  await page.getByRole('button', { name:'Словарь Стронга: Слово (G3056, G3588)', exact:true }).click();
  await expect(panel.locator('.bible-strong-definition')).toContainText('слово');
  await expect(panel.getByRole('button', { name:'G3588', exact:true })).toBeVisible();
  await panel.getByRole('button', { name:'G3588', exact:true }).click();
  await expect(panel.getByRole('button', { name:'G3588', exact:true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name:'Словарь Стронга: Бога (G2316)', exact:true }).focus();
  await page.keyboard.press('Enter');
  await expect(panel.locator('.bible-strong-definition')).toContainText('Бог');
  await panel.getByRole('button', { name:'Предыдущая статья' }).click();
  await expect(panel.getByRole('button', { name:'G3588', exact:true })).toHaveAttribute('aria-pressed', 'true');
  await panel.getByLabel('Номера', { exact:true }).check();
  await expect(page.locator('.bible-reader-page')).toHaveClass(/strong-show-numbers/);
  await expect(text).toHaveText(verseText);
  await expect(text.locator('.bible-rich-italic')).toHaveText('Слово');
  await panel.getByRole('button', { name:'Закрыть словарь Стронга' }).click();
  await expect(panel).toBeHidden();
  await expect(page.locator('.bible-strong-word-link')).toHaveCount(0);
  await text.getByRole('button', { name:'Сноска [a]', exact:true }).click();
  await expect(page.locator('.bible-verse-footnote-body')).toBeVisible();
});

test('@bible Strong search works offline and survives mode changes', async ({ app, appPage: page }) => {
  await taggedChapter(page);
  await page.goto(`${app.baseUrl}/bible/rst/43/2`);
  await page.getByRole('button', { name:'Стронг', exact:true }).click();
  const panel = page.getByRole('complementary', { name:'Словарь Стронга' });
  await panel.getByRole('textbox', { name:'Номер Стронга' }).fill('H1');
  await panel.getByRole('button', { name:'Найти', exact:true }).click();
  await expect(panel.locator('.bible-strong-definition')).toContainText('отец');
  await panel.getByRole('textbox', { name:'Номер Стронга' }).fill('G99999');
  await panel.getByRole('button', { name:'Найти', exact:true }).click();
  await expect(panel.locator('.bible-strong-definition')).toContainText('не найдена');
  await page.locator('.inductive-mode-button').click();
  await expect(panel).toBeHidden();
  await expect(page.locator('.inductive-mode-button')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name:'Стронг', exact:true }).click();
  await expect(panel).toBeVisible();
  await expect(page.locator('.inductive-mode-button')).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  await expect(page.getByRole('complementary', { name:'Словарь Стронга' })).toBeVisible();
});

test('@bible a slower Strong response cannot replace a later word', async ({ app, appPage: page }) => {
  await taggedChapter(page);
  let release!:() => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/strong?number=G3056', async route => {
    await blocked;
    await route.continue();
  });
  await page.goto(`${app.baseUrl}/bible/rst/43/2`);
  await page.getByRole('button', { name:'Стронг', exact:true }).click();
  const requested = page.waitForRequest('**/api/strong?number=G3056');
  await page.getByRole('button', { name:'Словарь Стронга: Слово (G3056, G3588)', exact:true }).click();
  await requested;
  await page.getByRole('button', { name:'Словарь Стронга: Бога (G2316)', exact:true }).click();
  const definition = page.locator('.bible-strong-definition');
  await expect(definition).toContainText('Бог');
  const earlier = page.waitForResponse('**/api/strong?number=G3056');
  release(); await earlier;
  await expect(definition).toContainText('Бог');
  await expect(page.locator('.bible-strong-choices button')).toHaveText(['G2316']);
});

test('@bible primary and comparison verses decode entities while preserving formatting and breaks', async ({ app, appPage: page }) => {
  await page.addInitScript(() => localStorage.setItem('biblenote.reader.translationModules', JSON.stringify(['rst', 'kjv'])));
  const verse = { chapter:2, verse:1, text:'&lt;Music&gt; &amp; Psalm', richText:{
    text:'<Music> & Psalm', decorations:[{ startOffset:0, endOffset:7, kind:'italic' }],
    breaks:[{ offset:8, kind:'paragraph' }]
  } };
  await page.route('**/api/bible/text?**', async route => {
    const response = await route.fetch();
    const body = await response.json(); body.verses = [verse];
    await route.fulfill({ response, json:body });
  });
  await page.route('**/api/bible/parallel-text?**', route => route.fulfill({ json:{
    baseModule:'rst', module:'kjv', rows:[{ baseChapter:2, baseVerse:1, verses:[verse] }]
  } }));
  await page.goto(`${app.baseUrl}/bible/rst/43/2`);
  const texts = page.locator('#bible-verse-2-1 [data-bible-copy]');
  await expect(texts).toHaveCount(2);
  for (const text of await texts.all()) {
    await expect(text).toHaveText('<Music> & Psalm');
    await expect(text.locator('.bible-rich-italic')).toHaveText('<Music>');
    await expect(text.locator('br.bible-rich-break.paragraph')).toHaveCount(1);
  }
});

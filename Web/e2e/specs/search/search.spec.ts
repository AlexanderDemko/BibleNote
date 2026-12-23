import { test, expect } from '../../fixtures/app.fixture.js';
import { openCacheDb, updatePageContent, upsertNotebook, upsertPageMetadata, upsertSection } from '../../../src/cache.js';

test('@search показывает индикатор, пока поиск не завершён', async ({ appPage: page }) => {
  let releaseSearch!: () => void;
  const searchCanFinish = new Promise<void>(resolve => { releaseSearch = resolve; });
  await page.route('**/api/search?**', async route => {
    await searchCanFinish;
    await route.continue();
  });

  const summary = page.locator('#notesSummary');
  const search = page.locator('#search');
  const notesViews = page.getByRole('tablist', { name:'Вид списка заметок' });
  await expect(summary).toHaveText('Заметки');
  await expect(notesViews).toBeVisible();
  await search.fill('Воскресение');

  const loading = page.locator('#tree .search-loading');
  await expect(loading).toBeVisible();
  await expect(summary).toHaveText('Результаты поиска');
  await expect(notesViews).toBeHidden();
  await expect(loading).toHaveAttribute('role', 'status');
  await expect(loading).toContainText('Идёт поиск…');

  releaseSearch();
  await expect(loading).toHaveCount(0);
  await expect(page.locator('#tree .search-result-row').filter({ hasText:'Благодать и надежда' })).toBeVisible();
  await search.clear();
  await expect(summary).toHaveText('Заметки');
  await expect(notesViews).toBeVisible();
});

test('@search ошибка поиска остаётся в списке результатов и не закрывает заметку', async ({ appPage: page, app }) => {
  await page.goto(`${app.baseUrl}/page/page-grace`);
  const note = page.locator('#content h2');
  await expect(note).toHaveText('Благодать и надежда');
  await page.route('**/api/search?**', route => route.abort('timedout'));

  await page.locator('#search').fill('Воскресение');

  await expect(page.locator('#tree').getByRole('alert')).toContainText('Не удалось выполнить поиск');
  await expect(note).toHaveText('Благодать и надежда');
});

test('@search полнотекстовый поиск находит заметку и открывает результат', async ({ appPage: page }) => {
  let noteSearchRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/search') noteSearchRequests += 1;
  });
  await page.locator('#search').fill('Воскресение');

  const result = page.locator('#tree .search-result-row').filter({ hasText: 'Благодать и надежда' });
  await expect(result).toBeVisible();
  const sourceResult = page.locator('#tree .source-row.search-result-row');
  await expect(sourceResult).toBeVisible();
  const sourceCountRightGap = await sourceResult.evaluate(row => {
    const count = row.querySelector('.count');
    if (!count) return Number.POSITIVE_INFINITY;
    return row.getBoundingClientRect().right - count.getBoundingClientRect().right;
  });
  expect(sourceCountRightGap).toBeLessThanOrEqual(12);
  await expect.poll(() => noteSearchRequests).toBe(1);
  await result.click();

  await expect(page.locator('#content h2')).toHaveText('Благодать и надежда');
  await expect(page.locator('#content')).toContainText('Воскресение');
  await page.waitForTimeout(500);
  expect(noteSearchRequests).toBe(1);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('onenote.searchHistory') || '[]')))
    .toContain('Воскресение');
});

test('@search общий поиск показывает текст Библии и открывает найденный стих', async ({ appPage: page }) => {
  let searchRequests = 0;
  page.on('request', request => {
    if (['/api/search', '/api/bible/text-search'].includes(new URL(request.url()).pathname)) searchRequests += 1;
  });
  await page.locator('#search').fill('В начале было Слово');

  const bibleGroup = page.locator('#tree .search-result-row').filter({ hasText:'Библия · Русский синодальный' });
  await expect(bibleGroup).toBeVisible();
  await expect(bibleGroup.locator('.count')).toHaveText('1 стих');

  const source = page.getByRole('combobox', { name:'Источник', exact:true });
  const viewSwitch = page.getByRole('group', { name:'Порядок результатов поиска' });
  const sourceBounds = (await source.boundingBox())!;
  const switchBounds = (await viewSwitch.boundingBox())!;
  expect(sourceBounds.x + sourceBounds.width).toBeLessThanOrEqual(switchBounds.x);
  expect(Math.abs(sourceBounds.y + sourceBounds.height / 2 - switchBounds.y - switchBounds.height / 2)).toBeLessThan(2);
  await expect(page.getByText('Результаты поиска', { exact:true })).toHaveCount(1);

  const initialRequests = searchRequests;
  const weight = viewSwitch.getByRole('button', { name:'Вес', exact:true });
  await weight.click();
  await expect(weight).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#tree .bible-text-search-row .count')).toBeVisible();
  expect(searchRequests).toBe(initialRequests);

  await page.locator('#tree .bible-text-search-row').filter({ hasText:'Ин 1:1' }).click();
  await expect(page.locator('#content h2')).toHaveText('От Иоанна 1');
  await expect(page.locator('#bible-verse-1-1')).toHaveClass(/selected/);
  await expect(page).toHaveURL(/\/bible\/rst\/43\/1\?verse=1$/);
});

test('@search фильтр ограничивает выдачу выбранным источником', async ({ appPage: page, app }) => {
  const folders = [
    { key:'literature', name:'Литература', title:'Файловая заметка' },
    { key:'archive', name:'Архив', title:'Архивная заметка' }
  ];
  const db = openCacheDb(app.dbPath);
  const now = new Date().toISOString();
  try {
    for (const folder of folders) {
      const notebook = { id:`folder:notebook:${folder.key}`, displayName:folder.name };
      const section = { id:`folder:section:${folder.key}`, displayName:folder.name };
      upsertNotebook(db, notebook, now);
      upsertSection(db, { ...section, parentNotebook:notebook }, now);
      upsertPageMetadata(db, {
        id:`folder:page:${folder.key}`, title:folder.title, parentNotebook:notebook, parentSection:section
      }, now);
      updatePageContent(db, `folder:page:${folder.key}`, 'Слово', '<p>Слово</p>', now, now, now);
    }
  } finally {
    db.close();
  }
  await page.route('**/api/data-sources', route => route.fulfill({ json:[
    { id:'source:graph', type:'graph', displayName:'OneNote Cloud' },
    ...folders.map(folder => ({
      id:`source:folder:${folder.key}`, type:'folder', displayName:folder.name,
      notebooks:[{ id:`folder:notebook:${folder.key}` }]
    }))
  ] }));
  await page.reload();
  await expect(page.locator('#status')).not.toContainText('Загрузка');

  const filter = page.getByRole('combobox', { name:'Источник', exact:true });
  await expect(filter).toBeHidden();
  const search = page.locator('#search');
  await page.getByRole('button', { name:'Использовать регулярное выражение' }).click();
  await search.fill('Воскресение|Слово');
  const note = page.locator('#tree [data-page-id="page-grace"]');
  const file = page.locator('#tree [data-page-id="folder:page:literature"]');
  const archive = page.locator('#tree [data-page-id="folder:page:archive"]');
  const verse = page.locator('#tree .bible-text-search-row');
  await expect(note).toBeVisible();
  await expect(file).toBeVisible();
  await expect(archive).toBeVisible();
  await expect(verse).toBeVisible();

  const folderSearch = page.waitForRequest(request => new URL(request.url()).pathname === '/api/search');
  await filter.focus();
  await filter.selectOption({ label:'Литература' });
  expect(new URL((await folderSearch).url()).searchParams.getAll('notebookId')).toEqual(['folder:notebook:literature']);
  await expect(file).toBeVisible();
  await expect(note).toHaveCount(0);
  await expect(archive).toHaveCount(0);
  await expect(verse).toHaveCount(0);
  await expect(filter).toBeFocused();

  await search.fill('Воскресение');
  await expect(page.getByText('Ничего не найдено', { exact:true })).toBeVisible();
  await expect(filter).toHaveValue('source:folder:literature');
  await filter.selectOption({ label:'OneNote Cloud' });
  await expect(note).toBeVisible();

  await search.fill('Воскресение|Слово');
  await filter.selectOption({ label:'Библия' });
  await expect(verse).toBeVisible();
  await expect(note).toHaveCount(0);
  await expect(file).toHaveCount(0);
  await filter.selectOption({ label:'Все источники' });
  await expect(note).toBeVisible();
  await expect(file).toBeVisible();
  await expect(archive).toBeVisible();
  await expect(verse).toBeVisible();
  await search.clear();
  await expect(filter).toBeHidden();
});

test('@search распознанная ссылка не ищется как текст Библии', async ({ appPage: page }) => {
  await page.locator('#search').fill('От Матфея 19:3-5');

  await expect(page.locator('#tree .search-loading')).toHaveCount(0);
  await expect(page.locator('#tree .bible-text-search-row')).toHaveCount(0);
  await expect(page.locator('#tree')).not.toContainText('Мф 9:9');
});

test('@search односимвольные слова не раздувают подсветку и первое совпадение активно', async ({ appPage: page }) => {
  await page.locator('#search').fill('в тяжбе');
  const result = page.locator('#tree .search-result-row').filter({ hasText:'Благодать и надежда' });
  await expect(result).toBeVisible();
  await result.click();

  await expect(page.locator('.match-nav .match-count')).toHaveText('1 / 1');
  await expect(page.locator('#content mark')).toHaveCount(1);
  await expect(page.locator('#content mark')).toHaveText(/тяжбе/i);
  await expect(page.locator('#content mark.current-match')).toHaveCount(1);

  await page.getByRole('button', { name:'Показать HTML' }).click();
  const htmlFrame = page.frameLocator('#content iframe.html-frame');
  await expect(htmlFrame.locator('[data-onenote-main-search]')).toHaveCount(1);

  await htmlFrame.locator('body').press('Control+f');
  await expect(page.locator('#pageFindWidget')).not.toHaveClass(/hidden/);
  await page.locator('#pageFindClose').click();

  await expect(htmlFrame.locator('[data-onenote-main-search-current]')).toHaveText(/тяжбе/i);

  const zoomBeforeForeignMessage = await htmlFrame.locator('html').evaluate(element => element.style.zoom);
  await page.evaluate(() => new Promise<void>(resolve => {
    const attacker = document.createElement('iframe');
    attacker.hidden = true;
    const handleMessage = (event:MessageEvent) => {
      if (event.source !== attacker.contentWindow || event.data?.type !== 'e2e-foreign-message-sent') return;
      window.removeEventListener('message', handleMessage);
      attacker.remove();
      resolve();
    };
    window.addEventListener('message', handleMessage);
    attacker.srcdoc = `<script>
      parent.document.querySelector('#content iframe.html-frame').contentWindow.postMessage({
        type:'onenote-html-zoom', zoom:3
      }, '*');
      parent.postMessage({ type:'e2e-foreign-message-sent' }, '*');
    <\/script>`;
    document.body.append(attacker);
  }));
  await expect.poll(() => htmlFrame.locator('html').evaluate(element => element.style.zoom))
    .toBe(zoomBeforeForeignMessage);
});

test('@search навигация по ссылке различает диапазон и повторы в HTML и полностью закрывается', async ({ appPage: page }) => {
  await page.evaluate(() => {
    const navigationStates: Array<Record<string, unknown>> = [];
    Object.defineProperty(window, '__e2eTargetNavigationStates', {
      configurable:true,
      value:navigationStates
    });
    window.addEventListener('message', event => {
      if (event.data?.type === 'onenote-target-navigation-state') navigationStates.push(event.data);
    });
  });
  await page.locator('#search').fill('Ин 3:16');

  const result = page.locator('#tree .search-result-row').filter({ hasText:'Благодать и надежда' });
  await expect(result).toBeVisible();
  await result.click();

  await expect(page.locator('.match-nav .match-count')).toHaveText('1 / 3');
  await page.getByRole('button', { name:'Показать HTML' }).click();
  const htmlFrame = page.locator('#content iframe.html-frame');
  await expect(htmlFrame).toBeVisible();
  let navigationStateRequest = 0;
  const requestNavigationState = async (requestId: string) => {
    await htmlFrame.evaluate((element, id) => {
      (element as HTMLIFrameElement).contentWindow?.postMessage({
        type:'onenote-target-navigation-state-request',
        requestId:id
      }, '*');
    }, requestId);
    await expect.poll(() => page.evaluate(id => {
      const states = (window as Window & {
        __e2eTargetNavigationStates?: Array<Record<string, unknown>>;
      }).__e2eTargetNavigationStates || [];
      return states.some(state => state.requestId === id);
    }, requestId)).toBe(true);
    return page.evaluate(id => {
      const states = (window as Window & {
        __e2eTargetNavigationStates?: Array<Record<string, unknown>>;
      }).__e2eTargetNavigationStates || [];
      return [...states].reverse().find(state => state.requestId === id);
    }, requestId) as Promise<{ index:number; matchIndex:string; scrollTop:number }>;
  };
  const waitForNavigationState = async (expectedIndex: number, label: string) => {
    let state: { index:number; matchIndex:string; scrollTop:number } | undefined;
    await expect.poll(async () => {
      state = await requestNavigationState(`${label}-${navigationStateRequest++}`);
      return state.matchIndex;
    }).toBe(String(expectedIndex));
    return state!;
  };
  const firstState = await waitForNavigationState(0, 'first');
  expect(firstState.index).toBe(0);

  await page.getByRole('button', { name:'Следующее совпадение' }).click();
  await expect(page.locator('.match-nav .match-count')).toHaveText('2 / 3');
  const secondState = await waitForNavigationState(1, 'second');
  expect(secondState.index).toBe(1);
  expect(Math.abs(secondState.scrollTop - firstState.scrollTop)).toBeLessThan(100);

  await page.getByRole('button', { name:'Следующее совпадение' }).click();
  await expect(page.locator('.match-nav .match-count')).toHaveText('3 / 3');
  const thirdState = await waitForNavigationState(2, 'third');
  expect(thirdState.index).toBe(2);
  expect(thirdState.scrollTop).toBeGreaterThan(secondState.scrollTop + 300);

  await page.getByRole('button', { name:'Закрыть навигацию по совпадениям' }).click();
  await expect(page.locator('.match-nav')).toHaveCount(0);
  const clearedFrame = page.frameLocator('#content iframe.html-frame');
  await expect(clearedFrame.locator('[data-onenote-target-match],[data-onenote-target-paragraph]')).toHaveCount(0);
  await expect(page).toHaveURL(/\/page\/page-grace$/);
});

let bibleStrongEnabled = localStorage.getItem('biblenote.strong.enabled') === '1'
  && localStorage.getItem('biblenote.inductive.mode') !== '1';
let bibleStrongNumbersVisible = localStorage.getItem('biblenote.strong.numbers') === '1';
let bibleStrongCurrent = null;
let bibleStrongHistory = [];
let bibleStrongHistoryIndex = -1;
const bibleStrongTextSources = new WeakMap();

function restoreBibleStrongMode() {
  const article = content.querySelector('.bible-reader-page');
  if (!article) return;
  bibleStrongEnabled = article.classList.contains('strong-mode');
  bibleStrongNumbersVisible = article.classList.contains('strong-show-numbers');
}

function bibleStrongRanges(richText, text) {
  return (Array.isArray(richText?.strongNumbers) ? richText.strongNumbers : []).filter(item => (
    Number.isInteger(item.startOffset) && Number.isInteger(item.endOffset)
    && item.startOffset >= 0 && item.endOffset <= text.length && item.endOffset > item.startOffset
    && Array.isArray(item.numbers) && item.numbers.some(number => /^[HG][1-9]\d*$/.test(number))
  ));
}

function bibleStrongSupported(result) {
  if (typeof result.hasStrongNumbers === 'boolean') return result.hasStrongNumbers;
  // Older Bible engines expose only the current chapter's word ranges.
  return (Array.isArray(result.verses) ? result.verses : [])
    .some(verse => bibleStrongRanges(verse.richText, bibleReaderDisplayText(verse.text)).length > 0);
}

function refreshBibleStrongMode() {
  content.querySelectorAll('.bible-reader-page').forEach(article => {
    article.classList.toggle('strong-mode', bibleStrongEnabled);
    article.classList.toggle('strong-show-numbers', bibleStrongNumbersVisible);
    const toggle = article.querySelector('.bible-strong-toggle');
    toggle?.classList.toggle('active', bibleStrongEnabled);
    toggle?.setAttribute('aria-pressed', String(bibleStrongEnabled));
    const panel = article.querySelector('.bible-strong-panel');
    if (panel) {
      panel.hidden = !bibleStrongEnabled;
      if (bibleStrongEnabled) renderBibleStrongPanel(panel);
    }
  });
  content.querySelectorAll('.bible-reader-page [data-strong-source]').forEach(element => {
    const source = bibleStrongTextSources.get(element);
    if (source) renderInductiveText(element, source.verse, source.text, source.richText);
  });
}

function setBibleStrongEnabled(enabled) {
  bibleStrongEnabled = enabled;
  localStorage.setItem('biblenote.strong.enabled', enabled ? '1' : '0');
  refreshBibleStrongMode();
}

function createBibleStrongControl() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'inductive-toolbar-button icon bible-strong-toggle';
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 18V5a2 2 0 0 1 2-2h10v7M4 18a2 2 0 0 1 2-2h3M4 18a2 2 0 0 0 2 2h5M8 7h5M8 10h3"/><circle cx="16" cy="16" r="4"/><path d="m19 19 3 3"/></svg>';
  button.title = 'Словарь Стронга по нажатию на слово';
  button.setAttribute('aria-label', 'Стронг');
  button.setAttribute('aria-pressed', String(bibleStrongEnabled));
  button.classList.toggle('active', bibleStrongEnabled);
  button.addEventListener('click', () => {
    if (!bibleStrongEnabled && inductiveMode) content.querySelector('.inductive-mode-button')?.click();
    setBibleStrongEnabled(!bibleStrongEnabled);
  });
  return button;
}

function createBibleStrongPanel(result, translations) {
  const panel = document.createElement('aside');
  panel.className = 'bible-strong-panel';
  panel.setAttribute('aria-label', 'Словарь Стронга');
  panel.hidden = !bibleStrongEnabled;
  panel.strongHasWords = [result, ...translations.flatMap(item => (item.rows || []).map(row => ({ verses:row.verses })))]
    .some(item => (item.verses || []).some(verse => bibleStrongRanges(verse.richText, String(verse.text || '')).length));
  panel.strongLocation = { module:result.module, bookIndex:result.bookIndex, chapter:result.chapter };
  renderBibleStrongPanel(panel);
  return panel;
}

function openBibleStrongEntry(numbers, word = '', history = true) {
  const valid = [...new Set(numbers.filter(number => /^[HG][1-9]\d*$/.test(number)))];
  if (!valid.length) return;
  bibleStrongCurrent = { numbers:valid, number:valid[0], word };
  if (history) {
    bibleStrongHistory = bibleStrongHistory.slice(0, bibleStrongHistoryIndex + 1);
    bibleStrongHistory.push({ ...bibleStrongCurrent });
    if (bibleStrongHistory.length > 100) bibleStrongHistory.shift();
    bibleStrongHistoryIndex = bibleStrongHistory.length - 1;
  }
  content.querySelectorAll('.bible-strong-panel').forEach(renderBibleStrongPanel);
}

function renderBibleStrongPanel(panel) {
  const request = Symbol();
  panel.strongRequest = request;
  panel.replaceChildren();
  const heading = document.createElement('div');
  heading.className = 'bible-strong-heading';
  const title = document.createElement('strong');
  title.textContent = 'Словарь Стронга';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Закрыть словарь Стронга');
  close.addEventListener('click', () => {
    setBibleStrongEnabled(false);
    content.querySelector('.bible-strong-toggle')?.focus();
  });
  heading.append(title, close);
  const navigation = document.createElement('div');
  navigation.className = 'bible-strong-navigation';
  for (const [delta, label, symbol] of [[-1, 'Предыдущая статья', '←'], [1, 'Следующая статья', '→']]) {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = symbol; button.setAttribute('aria-label', label);
    button.disabled = bibleStrongHistoryIndex + delta < 0 || bibleStrongHistoryIndex + delta >= bibleStrongHistory.length;
    button.addEventListener('click', () => {
      bibleStrongHistoryIndex += delta;
      const entry = bibleStrongHistory[bibleStrongHistoryIndex];
      openBibleStrongEntry([entry.number, ...entry.numbers], entry.word, false);
    });
    navigation.append(button);
  }
  const numbers = document.createElement('label');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox'; checkbox.checked = bibleStrongNumbersVisible;
  checkbox.addEventListener('change', () => {
    bibleStrongNumbersVisible = checkbox.checked;
    localStorage.setItem('biblenote.strong.numbers', checkbox.checked ? '1' : '0');
    content.querySelectorAll('.bible-reader-page').forEach(article => article.classList.toggle('strong-show-numbers', checkbox.checked));
  });
  numbers.append(checkbox, ' Номера'); navigation.append(numbers);
  const search = document.createElement('form');
  search.className = 'bible-strong-search';
  const input = document.createElement('input');
  input.placeholder = 'G26 или H7225'; input.setAttribute('aria-label', 'Номер Стронга');
  input.pattern = '[HhGg]0*[1-9][0-9]{0,4}'; input.required = true;
  const submit = document.createElement('button'); submit.type = 'submit'; submit.textContent = 'Найти';
  search.append(input, submit);
  search.addEventListener('submit', event => {
    event.preventDefault();
    const match = /^([HG])0*([1-9]\d{0,4})$/i.exec(input.value.trim());
    if (match) openBibleStrongEntry([match[1].toUpperCase() + Number(match[2])]);
  });
  panel.append(heading, navigation, search);
  if (!panel.strongHasWords) {
    const hint = document.createElement('p');
    hint.className = 'bible-strong-hint';
    hint.textContent = 'В этой главе нет разметки Стронга. Выберите перевод с номерами, чтобы открывать статьи по словам.';
    const switchModule = document.createElement('button');
    switchModule.type = 'button'; switchModule.className = 'bible-strong-switch';
    switchModule.textContent = 'Синодальный со Стронгом';
    switchModule.addEventListener('click', () => applyBibleReaderModule('rst-strong').catch(showBibleReaderActionError));
    panel.append(hint, switchModule);
  }
  const body = document.createElement('div');
  body.className = 'bible-strong-body'; body.setAttribute('aria-live', 'polite');
  panel.append(body);
  if (!bibleStrongCurrent) {
    body.textContent = panel.strongHasWords ? 'Нажмите на подчёркнутое слово в тексте.' : 'Можно также найти статью по номеру.';
    return;
  }
  const current = bibleStrongCurrent;
  if (current.word) {
    const word = document.createElement('div'); word.className = 'bible-strong-word'; word.textContent = current.word;
    body.append(word);
  }
  const choices = document.createElement('div'); choices.className = 'bible-strong-choices';
  for (const number of current.numbers) {
    const choice = document.createElement('button'); choice.type = 'button'; choice.textContent = number;
    choice.classList.toggle('active', number === current.number);
    choice.setAttribute('aria-pressed', String(number === current.number));
    choice.addEventListener('click', () => openBibleStrongEntry([number, ...current.numbers], current.word));
    choices.append(choice);
  }
  body.append(choices);
  const definition = document.createElement('div'); definition.className = 'bible-strong-definition';
  definition.textContent = 'Загрузка статьи…'; body.append(definition);
  api('/api/strong?number=' + encodeURIComponent(current.number)).then(result => {
    if (panel.strongRequest !== request) return;
    if (!result.found) definition.textContent = 'Статья ' + current.number + ' не найдена в установленном словаре.';
    else definition.innerHTML = result.html;
    definition.addEventListener('click', event => {
      const link = event.target.closest('[data-strong-number]');
      if (!link) return;
      event.preventDefault(); openBibleStrongEntry([link.dataset.strongNumber]);
    });
    const source = document.createElement('p'); source.className = 'bible-strong-source';
    source.textContent = [result.dictionaryName, result.attribution].filter(Boolean).join('. ');
    body.append(source);
  }).catch(error => {
    if (panel.strongRequest === request) definition.textContent = 'Не удалось загрузить статью. ' + (error.message || error);
  });
}

function attachBibleStrongWord(mark, ranges, text, start) {
  const numbers = [...new Set(ranges.flatMap(range => range.numbers).filter(number => /^[HG][1-9]\d*$/.test(number)))];
  const word = text.slice(Math.min(...ranges.map(range => range.startOffset)), Math.max(...ranges.map(range => range.endOffset)));
  mark.classList.add('bible-strong-word-link');
  mark.tabIndex = 0; mark.setAttribute('role', 'button');
  mark.setAttribute('aria-label', 'Словарь Стронга: ' + word + ' (' + numbers.join(', ') + ')');
  // CSS supplies numbers without adding characters to the verse or selections.
  if (ranges.some(range => range.startOffset === start)) mark.dataset.strongNumbers = numbers.join(' ');
  mark.title = word + ' · ' + numbers.join(', ');
  mark.addEventListener('click', event => {
    event.stopPropagation();
    if (!window.getSelection()?.isCollapsed) return;
    openBibleStrongEntry(numbers, word);
  });
  mark.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault(); event.stopPropagation(); openBibleStrongEntry(numbers, word);
  });
}

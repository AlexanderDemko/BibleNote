function uiLog(action, details) {
  if (!verboseLoggingEnabled || action === 'api.runtime-log') return;
  fetch('/api/runtime-log', {
    method:'POST',
    headers:{ 'Content-Type':'application/json' },
    body:JSON.stringify({ action, details })
  }).catch(() => {});
}

async function api(path, options) {
  const timeoutMs = options?.timeoutMs || 45000;
  const controller = new AbortController();
  const externalSignal = options?.signal;
  const abortFromExternalSignal = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', abortFromExternalSignal, { once:true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const fetchOptions = { ...(options || {}), signal:controller.signal };
  delete fetchOptions.timeoutMs;
  const method = fetchOptions.method || 'GET';
  const startedAt = Date.now();
  if (path !== '/api/runtime-log') uiLog('api.request', { method, path, timeoutMs });
  let response;
  let text = '';
  try {
    response = await fetch(path, fetchOptions);
    text = await response.text();
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? externalSignal?.aborted ? 'Request cancelled' : 'Request timed out after ' + timeoutMs + ' ms'
      : (error?.message || String(error));
    uiLog('api.error', { method, path, durationMs:Date.now() - startedAt, error:message });
    if (error?.name === 'AbortError') throw new Error(message);
    throw error;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener('abort', abortFromExternalSignal);
  }
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error:text || 'Invalid JSON response' };
  }
  if (!response.ok) {
    const error = new Error(body.error || 'Request failed');
    error.status = response.status;
    uiLog('api.error', { method, path, status:response.status, durationMs:Date.now() - startedAt, error:error.message });
    throw error;
  }
  if (!response.ok) throw new Error(body.error || 'Ошибка запроса');
  uiLog('api.response', { method, path, status:response.status, durationMs:Date.now() - startedAt });
  return body;
}

function decodeHtmlText(value) {
  const textarea = document.createElement('textarea');
  textarea.innerHTML = String(value || '');
  return textarea.value;
}

function normalizeParagraphText(value) {
  return decodeHtmlText(value).replace(/\s+/g, ' ').trim();
}

function pageHtmlFrameSrcdoc(rawHtml, bibleParagraphs, targetParagraphIndexes = [], targetBibleOccurrences = []) {
  const normalizeBibleHref = href => String(href || '').trim()
    .replace(/^https?:\/\/isbtBibleVerse:/i, 'isbtBibleVerse:')
    .replace(/^https?:\/\/bnVerse:/i, 'bnVerse:');
  const bibleHref = href => {
    const value = normalizeBibleHref(href);
    const protocol = /^(?:isbtBibleVerse|bnVerse):/i;
    if (protocol.test(value)) return value;
    try {
      const decoded = normalizeBibleHref(decodeURIComponent(value));
      return protocol.test(decoded) ? decoded : '';
    } catch {
      return '';
    }
  };
  const isGraphImageSrc = src => {
    try {
      const value = new URL(String(src || ''), location.href);
      return value.protocol === 'https:' && value.hostname === 'graph.microsoft.com' && value.pathname.startsWith('/v1.0/');
    } catch {
      return false;
    }
  };
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml || '', 'text/html');
  const pageViewStyle = doc.createElement('style');
  pageViewStyle.textContent = `
    body.onenote-com-page:not([data-biblenote-renderer]) {
      box-sizing:border-box; min-height:100vh; margin:0; padding:48px 24px 80px;
      background:#fff; color:#000; font:11pt/1.42 Calibri,"Segoe UI",sans-serif;
    }
    body.onenote-com-page:not([data-biblenote-renderer]) h1 { margin:0; padding:0 0 8px; border-bottom:1px solid #aaa; font:20pt/1.15 "Calibri Light",Calibri,"Segoe UI",sans-serif; font-weight:400; }
    body.onenote-com-page:not([data-biblenote-renderer]) .onenote-outline { margin-top:64px; }
    body.onenote-com-page:not([data-biblenote-renderer]) .onenote-paragraph:empty { min-height:1em; }
    body.onenote-com-page:not([data-biblenote-renderer]) .onenote-paragraph > .onenote-children { margin-left:1.5em; }
    body.onenote-com-page { padding-right:24px; padding-left:24px; }
    html.onenote-page-focus-mode body.onenote-com-page { padding-top:76px !important; }
    @media(max-width:700px) { body.onenote-com-page { padding-right:16px !important; padding-left:16px !important; } }
  `;
  doc.head.append(pageViewStyle);
  const pageFindStyle = doc.createElement('style');
  pageFindStyle.textContent = '[data-onenote-page-find],[data-onenote-main-search]{padding:0;background:#f5d76e;color:inherit;border-radius:2px;}[data-onenote-page-find-current],[data-onenote-main-search-current]{background:#c99cff;outline:2px solid #7454a6;outline-offset:1px;}';
  doc.head.append(pageFindStyle);
  for (const link of doc.querySelectorAll('a[href]')) {
    const href = bibleHref(link.getAttribute('href'));
    if (!href) continue;
    link.setAttribute('data-onenote-bible-href', href);
    link.setAttribute('href', href);
    link.setAttribute('target', '_self');
  }
  for (const image of doc.querySelectorAll('img[src]')) {
    const src = image.getAttribute('src') || '';
    if (!isGraphImageSrc(src)) continue;
    const absoluteSrc = new URL(src, location.href).toString();
    image.setAttribute('data-onenote-original-src', absoluteSrc);
    image.setAttribute('src', '/api/onenote-image?src=' + encodeURIComponent(absoluteSrc));
    image.setAttribute('loading', 'lazy');
    image.setAttribute('decoding', 'async');
    image.removeAttribute('srcset');
  }
  const paragraphItems = (Array.isArray(bibleParagraphs) ? bibleParagraphs : [bibleParagraphs])
    .map(item => {
      if (typeof item === 'string') return { index:undefined, text:normalizeParagraphText(item), references:[] };
      return {
        index:Number.isInteger(Number(item?.index)) ? Number(item.index) : undefined,
        text:normalizeParagraphText(item?.text || ''),
        references:Array.isArray(item?.references) ? item.references : []
      };
    })
    .filter(item => item.text || item.references.length > 0);
  if (paragraphItems.length > 0) {
    const style = doc.createElement('style');
    style.textContent = `
      [data-onenote-target-paragraph="true"] { background:rgba(116,84,166,.16)!important; box-shadow:inset 4px 0 0 #7454a6!important; outline:1px solid rgba(116,84,166,.35)!important; scroll-margin:80px!important; }
      [data-onenote-target-paragraph-current="true"] { background:rgba(116,84,166,.26)!important; outline:2px solid #7454a6!important; outline-offset:1px!important; }
      [data-onenote-target-match="true"] { background:rgba(116,84,166,.3)!important; outline:1px solid #7454a6!important; outline-offset:1px!important; border-radius:3px!important; box-decoration-break:clone; -webkit-box-decoration-break:clone; scroll-margin:80px!important; }
      [data-onenote-target-match="true"], [data-onenote-target-match="true"] * { color:#40225d!important; }
      [data-onenote-target-match-current="true"] { background:#7454a6!important; outline:2px solid #7454a6!important; }
      [data-onenote-target-match-current="true"], [data-onenote-target-match-current="true"] * { color:#fff!important; }
    `;
    doc.head.append(style);
    const used = new Set();
    const usedLinks = new Set();
    const activeTargetIndexByParagraph = new Map(
      targetParagraphIndexes.filter(Number.isInteger).map((paragraphIndex, targetIndex) => [paragraphIndex, targetIndex])
    );
    const markParagraphElement = (element, paragraphIndex) => {
      used.add(element);
      if (Number.isInteger(paragraphIndex)) element.setAttribute('data-onenote-paragraph-index', String(paragraphIndex));
      const targetIndex = activeTargetIndexByParagraph.get(paragraphIndex);
      if (Number.isInteger(targetIndex)) {
        element.setAttribute('data-onenote-target-paragraph', 'true');
        element.setAttribute('data-onenote-target-paragraph-index', String(targetIndex));
        if (targetIndex === 0) element.setAttribute('data-onenote-target-paragraph-current', 'true');
      }
    };
    const refMatchesTarget = (link, references) => {
      const linkText = normalizeParagraphText(link.textContent);
      const href = normalizeBibleHref(decodeURIComponent(link.getAttribute('data-onenote-bible-href') || link.getAttribute('href') || ''));
      return references.some(ref => {
        const original = normalizeParagraphText(ref?.originalText);
        const normalized = normalizeParagraphText(ref?.normalizedRef);
        if (original && linkText === original) return true;
        if (normalized && linkText === normalized) return true;
        const bookIndex = Number(ref?.bookIndex);
        const chapter = Number(ref?.chapter);
        const verse = Number(ref?.verse);
        if (!Number.isInteger(bookIndex) || !Number.isInteger(chapter) || !Number.isInteger(verse)) return false;
        return href.includes('/' + bookIndex + ' ' + chapter + ':' + verse)
          || href.includes('/' + bookIndex + '%20' + chapter + ':' + verse);
      });
    };
    const markReferenceLinks = (element, paragraphItem) => {
      if (!element) return;
      const links = [...element.querySelectorAll('a[href],a[data-onenote-bible-href]')]
        .filter(link => !element.matches('li') || link.closest('li') === element);
      for (const ref of paragraphItem.references) {
        const key = bibleOccurrenceKey({
          paragraphIndex:paragraphItem.index,
          startIndex:ref?.startIndex,
          endIndex:ref?.endIndex
        });
        if (!key) continue;
        const link = links.find(item => !usedLinks.has(item) && refMatchesTarget(item, [ref]));
        if (!link) continue;
        usedLinks.add(link);
        link.setAttribute('data-onenote-bible-occurrence', key);
      }
    };
    const directNestedLists = element => element.matches('li')
      ? [...element.children].filter(child => child.matches('ol,ul'))
      : [];
    const targetCandidateText = element => {
      if (directNestedLists(element).length === 0) return normalizeParagraphText(element.textContent);
      return normalizeParagraphText([...element.childNodes]
        .filter(node => node.nodeType !== Node.ELEMENT_NODE || !node.matches('ol,ul'))
        .map(node => node.textContent || '')
        .join(''));
    };
    const targetHighlightElement = (element, targetText, references) => {
      const paragraphBlockSelector = 'p,li,blockquote,h1,h2,h3,h4,h5,h6';
      const allNestedParagraphBlocks = element.matches(paragraphBlockSelector)
        ? []
        : [...element.querySelectorAll(paragraphBlockSelector)];
      const nestedParagraphBlocks = allNestedParagraphBlocks.filter(block => !used.has(block));
      const matchingParagraphBlock = nestedParagraphBlocks
        .map(block => ({ block, text:targetCandidateText(block) }))
        .filter(item => item.text && targetText && item.text.includes(targetText))
        .sort((left, right) => left.text.length - right.text.length)[0]?.block;
      if (matchingParagraphBlock) return matchingParagraphBlock;
      const referenceParagraphBlock = nestedParagraphBlocks.find(block =>
        [...block.querySelectorAll('a[href],a[data-onenote-bible-href]')]
          .some(link => refMatchesTarget(link, references))
      );
      if (referenceParagraphBlock) return referenceParagraphBlock;
      if (element.matches('td,th') && allNestedParagraphBlocks.length > 0) return null;
      const nestedLists = directNestedLists(element);
      if (nestedLists.length === 0) return element;
      const directBlocks = [...element.children]
        .filter(child => !child.matches('ol,ul'));
      const matchingBlock = directBlocks
        .map(block => ({ block, text:targetCandidateText(block) }))
        .filter(item => item.text && (!targetText || item.text.includes(targetText)))
        .sort((left, right) => left.text.length - right.text.length)[0]?.block;
      if (matchingBlock) return matchingBlock;
      const referenceBlock = directBlocks.find(block =>
        [...block.querySelectorAll('a[href],a[data-onenote-bible-href]')]
          .some(link => refMatchesTarget(link, references))
      );
      if (referenceBlock) return referenceBlock;
      const ownNodes = [...element.childNodes]
        .filter(node => node.nodeType !== Node.ELEMENT_NODE || !node.matches('ol,ul'));
      if (ownNodes.length === 0) return element;
      const wrapper = doc.createElement('span');
      wrapper.style.display = 'block';
      element.insertBefore(wrapper, nestedLists[0]);
      ownNodes.forEach(node => wrapper.append(node));
      return wrapper;
    };
    const candidateRows = [...doc.body.querySelectorAll('p,div,li,td,th,blockquote,h1,h2,h3,h4,h5,h6')]
      .map(element => ({ element, text:targetCandidateText(element) }))
      .filter(candidate => candidate.text);
    const exactCandidatesByText = new Map();
    for (const candidate of candidateRows) {
      const exactCandidates = exactCandidatesByText.get(candidate.text) || [];
      exactCandidates.push(candidate.element);
      exactCandidatesByText.set(candidate.text, exactCandidates);
    }
    const bibleLinks = [...doc.body.querySelectorAll('a[href],a[data-onenote-bible-href]')];
    const unmatchedParagraphs = [];
    for (const paragraphItem of paragraphItems) {
      const targetText = paragraphItem.text;
      let best = null;
      if (targetText) {
        const exactElement = (exactCandidatesByText.get(targetText) || []).find(element => !used.has(element));
        if (exactElement) {
          best = { element:exactElement, text:targetText };
        } else for (const candidate of candidateRows) {
          if (used.has(candidate.element)) continue;
          if (!candidate.text.includes(targetText)) continue;
          if (!best || candidate.text.length < best.text.length) best = candidate;
        }
      }
      if (best?.element) {
        markReferenceLinks(best.element, paragraphItem);
        const highlightElement = targetHighlightElement(best.element, targetText, paragraphItem.references);
        if (highlightElement) markParagraphElement(highlightElement, paragraphItem.index);
      } else {
        unmatchedParagraphs.push(paragraphItem);
      }
    }
    for (const paragraphItem of unmatchedParagraphs) {
      const link = bibleLinks.find(item => !usedLinks.has(item) && refMatchesTarget(item, paragraphItem.references));
      const target = link?.closest('li,p,td,th,blockquote,div') || link;
      if (target && !used.has(target)) {
        markReferenceLinks(target, paragraphItem);
        const highlightElement = targetHighlightElement(target, paragraphItem.text, paragraphItem.references);
        if (highlightElement) markParagraphElement(highlightElement, paragraphItem.index);
      }
    }
    for (const [targetIndex, occurrence] of (Array.isArray(targetBibleOccurrences) ? targetBibleOccurrences : []).entries()) {
      const key = bibleOccurrenceKey(occurrence);
      if (!key) continue;
      const target = doc.querySelector('[data-onenote-bible-occurrence="' + CSS.escape(key) + '"]');
      if (!target) continue;
      target.setAttribute('data-onenote-target-match', 'true');
      target.setAttribute('data-onenote-target-match-index', String(targetIndex));
      if (targetIndex === 0) target.setAttribute('data-onenote-target-match-current', 'true');
    }
  }
  doc.documentElement.dataset.contentTheme = document.documentElement.dataset.theme === 'c' ? 'dark' : 'light';
  if (doc.documentElement.dataset.contentTheme === 'dark') {
    doc.documentElement.setAttribute('data-content-theme-pending', '');
    const pendingStyle = doc.createElement('style');
    pendingStyle.textContent = 'html[data-content-theme-pending]{background:#1f1e24!important}html[data-content-theme-pending] body{visibility:hidden!important}';
    doc.head.append(pendingStyle);
  }
  const themeScript = doc.createElement('script');
  themeScript.src = new URL('/ui/content-theme.js', location.href).href;
  themeScript.referrerPolicy = 'no-referrer';
  doc.body.append(themeScript);
  const bridgeScript = doc.createElement('script');
  bridgeScript.src = new URL('/ui/page-frame-bridge.js', location.href).href;
  bridgeScript.referrerPolicy = 'no-referrer';
  doc.body.append(bridgeScript);
  return '<!doctype html>\n' + doc.documentElement.outerHTML;
}

async function loadPageHtmlWithFallback(params, options = {}) {
  try {
    return { ...(await api('/api/page-html?' + params.toString(), { timeoutMs:5000, signal:options.signal })), degraded:false };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const rawParams = new URLSearchParams(params);
    rawParams.set('raw', '1');
    const raw = await api('/api/page-html?' + rawParams.toString(), { timeoutMs:5000, signal:options.signal });
    return {
      ...raw,
      degraded:true,
      warning:'HTML показан из локального кэша без обновления библейских ссылок: ' + (error?.message || String(error))
    };
  }
}

function postHtmlFrameZoom(frame, percent) {
  const zoom = Math.max(50, Math.min(300, Number(percent) || 100)) / 100;
  frame?.contentWindow?.postMessage({ type:'onenote-html-zoom', zoom }, '*');
}

function postContentTheme(frame) {
  frame?.contentWindow?.postMessage({
    type:'onenote-content-theme',
    theme:document.documentElement.dataset.theme === 'c' ? 'dark' : 'light'
  }, '*');
}

function waitForHtmlFrameReady(frame, signal) {
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', handleMessage);
      frame.removeEventListener('load', finish);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const handleMessage = event => {
      if (event.source !== frame.contentWindow || event.data?.type !== 'onenote-html-ready') return;
      finish();
    };
    window.addEventListener('message', handleMessage);
    frame.addEventListener('load', finish);
    signal?.addEventListener('abort', finish, { once:true });
    if (signal?.aborted) finish();
  });
}

async function parseBibleRefLink(rawRef) {
  uiLog('ui.openBibleRef', { rawRef });
  const normalizedRef = String(rawRef || '').trim()
    .replace(/^https?:\/\/isbtBibleVerse:/i, 'isbtBibleVerse:')
    .replace(/^https?:\/\/bnVerse:/i, 'bnVerse:');
  const params = new URLSearchParams({ ref:normalizedRef, module:currentBibleModule() });
  return api('/api/bible/parse-link?' + params.toString());
}

async function openBibleRef(rawRef) {
  const result = await parseBibleRefLink(rawRef);
  if (result.reference) await showBibleText(result.reference);
}

async function openBibleRefInReader(rawRef) {
  const result = await parseBibleRefLink(rawRef);
  if (result.reference) await openBibleTextInReader(result.reference);
}

window.bibleNoteOpenBibleRef = openBibleRef;
window.bibleNoteOpenBibleRefInReader = openBibleRefInReader;

window.addEventListener('message', event => {
  const data = event.data || {};
  if (data.type === 'onenote-page-find-open') {
    const frame = visiblePageHtmlFrame();
    if (!frame || event.source !== frame.contentWindow) return;
    openPageFind();
    return;
  }
  if (data.type === 'onenote-page-find-result') {
    const frame = visiblePageHtmlFrame();
    if (!frame || event.source !== frame.contentWindow || pageFindWidget.classList.contains('hidden')) return;
    if (String(data.query || '') !== pageFindInput.value) return;
    setPageFindStatus(Math.max(0, Number(data.count) || 0), Number.isInteger(data.index) ? data.index : -1);
    return;
  }
  if (data.type !== 'onenote-bible-link' || typeof data.href !== 'string') return;
  openBibleRef(data.href).catch(showError);
});

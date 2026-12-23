import './env.js';
import { app, BrowserWindow, dialog, Menu, MenuItem, shell } from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFolderSelection } from './folder-picker.js';
import { seedBundledBibleModules } from './bundled-bible-modules.js';
import { listenOnLoopbackWithFallback } from './loopback-server.js';
import { ensureOfficeTrustedProtocol, isOfficeTrustedProtocol } from './office-trusted-protocol.js';
import { isMainBibleAction, mainBibleActionScript } from './main-bible-action.js';
import { quickAnalyzeCurrentPage } from './ribbon-api.js';
import { activateOneNoteWindow } from './onenote-foreground.js';
import { SingleFlight } from './single-flight.js';
import { SessionCache } from './session-cache.js';
import { findLegacyBibleHandler, legacyBibleChapterLink, legacyBibleVerseLink, legacyBibleLinkFromExternal, openLegacyBibleChapter } from './legacy-bible.js';
import { BibleProtocolSettings, loadPreviousBibleProtocolCommands, notifyBibleProtocolAssociationsChanged, readBibleProtocolCommands, writeBibleProtocolCommands } from './bible-protocol-settings.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const uiPort = Number(process.env.ONENOTE_CACHE_UI_PORT ?? '4312');
let electronControlPort = Number(process.env.ONENOTE_ELECTRON_CONTROL_PORT ?? String(uiPort + 1));
const bibleNotePort = Number(process.env.BIBLENOTE_API_PORT ?? '5000');
const bibleNoteUrl = process.env.BIBLENOTE_API_URL ?? `http://127.0.0.1:${bibleNotePort}`;
const primaryBibleProtocol = 'bnverse';
const legacyBibleProtocol = 'isbtbibleverse';
const bibleProtocols = [primaryBibleProtocol, legacyBibleProtocol] as const;

let bibleNoteProcess: ChildProcess | undefined;
let uiProcess: ChildProcess | undefined;
let ribbonWorkerProcess: ChildProcess | undefined;
let controlServer: http.Server | undefined;
let lastFolderPickerPath: string | undefined;
let lastMyBibleMapPath: string | undefined;
let lastMyBibleFootnotesPath: string | undefined;
let mainWindow: BrowserWindow | undefined;
let biblePopupWindow: BrowserWindow | undefined;
let bibleNoteEnsurePromise: Promise<void> | undefined;
let fullUiEnsurePromise: Promise<void> | undefined;
const ribbonActionOperations = new SingleFlight<void>(1);
const legacyBibleHandler = new SessionCache(findLegacyBibleHandler);
const oneNoteIntegrationStatus = new SessionCache(() => runOneNoteRibbonRegistrar('status'));
let uiProcessLog = '';
let uiProcessExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
const mainCodeStartedAt = Date.now();
// An external launcher can include native executable loading in these timings.
const launcherStartedAt = Number(process.env.BIBLENOTE_STARTUP_LAUNCHED_AT);
const startupStartedAt = Number.isFinite(launcherStartedAt) && launcherStartedAt > 0
  ? launcherStartedAt : Math.round(performance.timeOrigin);
let startupLogPath = '';
let pendingBibleLink = findBibleProtocolArg(process.argv);
let applicationInitialized = false;
let pendingOneNoteRibbonAction = findOneNoteRibbonAction(process.argv);
let rendererRecoveryPromise: Promise<void> | undefined;
let rendererUnresponsiveTimer: NodeJS.Timeout | undefined;
let rendererHealthTimer: NodeJS.Timeout | undefined;
let rendererHealthFailures = 0;
let rendererRecoveryAttempts: number[] = [];
let isQuitting = false;

function logStartup(message: string): void {
  const line = `[electron startup +${Date.now() - startupStartedAt}ms] ${message}`;
  console.log(line);
  if (startupLogPath) {
    try {
      fs.appendFileSync(startupLogPath, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch {
      // Startup logging must not prevent the desktop shell from opening.
    }
  }
}

function request(url: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.on('end', () => resolve({
        statusCode: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.setTimeout(1500, () => {
      req.destroy(new Error(`Timed out while requesting ${url}`));
    });
  });
}

function findBibleProtocolArg(argv: string[]): string | undefined {
  return argv.find(arg => /^(?:bnVerse|isbtBibleVerse):/i.test(arg));
}

type OneNoteRibbonAction = 'open-bible' | 'analyze-current' | 'quick-analyze' | 'open';

function findOneNoteRibbonAction(argv: string[]): OneNoteRibbonAction | undefined {
  const value = argv
    .find(arg => arg.startsWith('--onenote-ribbon-action='))
    ?.slice('--onenote-ribbon-action='.length);
  return value === 'open-bible' || value === 'analyze-current' || value === 'quick-analyze' || value === 'open'
    ? value
    : undefined;
}

function uiUrl(pathname = '/'): string {
  return `http://127.0.0.1:${uiPort}${pathname}`;
}

function uiBiblePopupUrl(link: string): string {
  return uiUrl(`/?bibleVersePopup=1&openBibleRef=${encodeURIComponent(link)}`);
}

function registerBibleProtocolHandler(): boolean {
  const registered = bibleProtocols.map(protocol => process.defaultApp
    ? app.setAsDefaultProtocolClient(
        protocol,
        process.execPath,
        [path.resolve(process.argv[1] ?? '')]
      )
    : app.setAsDefaultProtocolClient(protocol)).every(Boolean);
  const officeTrusted = bibleProtocols.map(protocol => ensureOfficeTrustedProtocol(protocol)).every(Boolean);
  return registered && officeTrusted;
}

async function setBibleProtocolHandler(enabled: boolean): Promise<void> {
  if (process.platform !== 'win32') {
    if (enabled && registerBibleProtocolHandler()) return;
    throw new Error('Выбор версии BibleNote доступен только в Windows.');
  }
  const previousFile = path.join(app.getPath('userData'), 'previous-bible-protocols.json');
  const settings = new BibleProtocolSettings({
    registered:() => bibleProtocols.every(protocol => app.isDefaultProtocolClient(protocol)),
    register:registerBibleProtocolHandler,
    notifyChanged:notifyBibleProtocolAssociationsChanged,
    readCommands:readBibleProtocolCommands,
    writeCommands:writeBibleProtocolCommands,
    loadPrevious:() => loadPreviousBibleProtocolCommands(previousFile),
    savePrevious:commands => {
      fs.mkdirSync(path.dirname(previousFile), { recursive:true });
      fs.writeFileSync(previousFile, JSON.stringify(commands), 'utf8');
    },
    findLegacy:() => legacyBibleHandler.get(),
    legacyBridgeCommand:() => [process.execPath, ...(process.defaultApp ? [path.resolve(process.argv[1] ?? '')] : []),
      '--open-legacy-bible-link', '%1'].map(argument => `"${argument}"`).join(' '),
    exists:executable => {
      try { return fs.statSync(executable).isFile(); } catch { return false; }
    }
  });
  await settings.setEnabled(enabled);
}

async function forwardBibleLinkToLegacy(link: string): Promise<void> {
  const executable = await legacyBibleHandler.get();
  if (!executable) throw new Error('Старый BibleNote не найден.');
  await openLegacyBibleChapter(executable, legacyBibleLinkFromExternal(link));
}

function usesLegacyBibleProtocolHandler(): boolean {
  return process.platform === 'win32'
    && !bibleProtocols.every(protocol => app.isDefaultProtocolClient(protocol));
}

async function bibleProtocolStatus(): Promise<{
  available: boolean;
  registered: boolean;
  protocol: string;
  legacyProtocols: string[];
  officeTrusted: boolean;
}> {
  return {
    available:true,
    registered:bibleProtocols.every(protocol => app.isDefaultProtocolClient(protocol)),
    protocol:'bnVerse',
    legacyProtocols:['isbtBibleVerse'],
    officeTrusted:(await Promise.all(bibleProtocols.map(protocol => isOfficeTrustedProtocol(protocol)))).every(Boolean)
  };
}

async function openBibleLink(link: string): Promise<void> {
  if (usesLegacyBibleProtocolHandler()) {
    await forwardBibleLinkToLegacy(link);
    logStartup('bible link forwarded to legacy BibleNote because v4 handling is disabled');
    return;
  }
  logStartup('bible link received');
  pendingBibleLink = link;
  await ensureFullUi(false);
  await waitForCacheUi(45000);
  const nextLink = pendingBibleLink;
  pendingBibleLink = undefined;
  if (!nextLink) return;
  const target = mainWindow;
  if (target && !target.isDestroyed() && target.webContents.getURL().startsWith(uiUrl('/'))) {
    const openInReader = await target.webContents.executeJavaScript(
      `localStorage.getItem('biblenote.onenoteLinksOpenInBible') === 'true'`,
      true
    ).catch(() => false);
    if (openInReader) {
      const script = `typeof window.bibleNoteOpenBibleRefInReader === 'function' ? Promise.resolve(window.bibleNoteOpenBibleRefInReader(${JSON.stringify(nextLink)})).then(() => true) : false`;
      const handled = await target.webContents.executeJavaScript(script, true);
      if (handled) {
        focusMainWindow(true);
        logStartup('bible link opened in main Bible reader');
        return;
      }
    }
  }
  let popup = biblePopupWindow;
  if (!popup || popup.isDestroyed()) {
    popup = createBiblePopupWindow();
    biblePopupWindow = popup;
  } else if (popup.webContents.getURL().startsWith(uiUrl('/'))) {
    const script = `typeof window.bibleNoteOpenBibleRef === 'function' ? Promise.resolve(window.bibleNoteOpenBibleRef(${JSON.stringify(nextLink)})).then(() => true) : false`;
    const handled = await popup.webContents.executeJavaScript(script, true);
    if (handled) {
      if (popup.isMinimized()) popup.restore();
      popup.show();
      popup.focus();
      logStartup('bible link opened in existing popup');
      return;
    }
  }
  logStartup('bible link requires popup navigation');
  await popup.loadURL(uiBiblePopupUrl(nextLink));
  if (popup.isDestroyed()) return;
  popup.show();
  popup.focus();
}

function oneNoteRibbonRoot(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const packagedRoot = process.resourcesPath
    ? path.join(process.resourcesPath, 'OneNoteRibbon')
    : '';
  const developmentRoot = path.resolve(__dirname, '..', 'vendor', 'OneNoteRibbon');
  return existingPath(packagedRoot, developmentRoot);
}

function runOneNoteRibbonRegistrar(action: 'status' | 'install' | 'uninstall' | 'configure'): Promise<Record<string, unknown>> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ available:false, platform:process.platform });
  }
  const root = oneNoteRibbonRoot();
  const registrar = root
    ? path.join(root, 'BibleNote.OneNoteRibbon.Registrar.exe')
    : undefined;
  if (!root || !registrar || !fs.existsSync(registrar)) {
    return Promise.resolve({
      available:false,
      platform:process.platform,
      error:'Компоненты интеграции с OneNote не включены в эту сборку.'
    });
  }

  return new Promise((resolve, reject) => {
    execFile(registrar, [
      action,
      '--root', root,
      '--exe', process.execPath,
      '--control-url', `http://127.0.0.1:${electronControlPort}`
    ], {
      windowsHide:true,
      encoding:'utf8',
      maxBuffer:1024 * 1024
    }, (error, stdout, stderr) => {
      let result: Record<string, unknown>;
      try {
        result = JSON.parse(stdout.trim() || '{}') as Record<string, unknown>;
      } catch {
        reject(new Error((stderr || stdout || error?.message || 'Регистратор OneNote вернул некорректный ответ.').trim()));
        return;
      }
      if (error) {
        reject(new Error(String(result.error || stderr || error.message)));
        return;
      }
      resolve(result);
    });
  });
}

async function showRibbonActivity(
  message: string,
  kind: 'info' | 'running' | 'success' | 'error' = 'info',
  sticky = kind === 'running'
): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  await mainWindow.webContents.executeJavaScript(
    `typeof showActivity === 'function' && showActivity(${JSON.stringify(message)}, ${JSON.stringify(kind)}, ${JSON.stringify(sticky)})`,
    true
  ).catch(() => undefined);
}

async function showOneNotePageLoading(pageTitle = ''): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  await mainWindow.webContents.executeJavaScript(
    `typeof showRibbonPageLoading === 'function' && showRibbonPageLoading(${JSON.stringify(pageTitle)})`,
    true
  ).catch(() => undefined);
}

async function showOneNotePageLoadingError(message: string): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  await mainWindow.webContents.executeJavaScript(
    `typeof showRibbonPageLoadingError === 'function' && showRibbonPageLoadingError(${JSON.stringify(message)})`,
    true
  ).catch(() => undefined);
}

async function fetchOneNoteRibbonRoute(route: string): Promise<Response> {
  const attempts = 40;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const response = await fetch(uiUrl(`/api/ribbon/${route}`), { method:'POST' });
    if (response.status !== 503 || attempt === attempts) return response;
    await response.text().catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('BibleNote cache did not become ready.');
}

async function refreshCurrentOneNotePageInBackground(): Promise<void> {
  const response = await fetchOneNoteRibbonRoute('analyze-current');
  if (response.ok) return;
  const text = await response.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  throw new Error(body?.error || text || `HTTP ${response.status}`);
}

async function performOneNoteRibbonAction(action: OneNoteRibbonAction): Promise<void> {
  if (action === 'quick-analyze') {
    await ensureBibleNote();
    const result = await quickAnalyzeCurrentPage(bibleNoteUrl);
    logStartup(`OneNote Ribbon quick-analyze completed result=${JSON.stringify(result)}`);
    return;
  }

  if (action === 'analyze-current' && !uiProcess) {
    await ensureBibleNote();
    const result = await runRibbonWorker(action);
    logStartup(`OneNote Ribbon analyze-current completed without UI result=${JSON.stringify(result)}`);
    return;
  }

  if (action === 'open-bible' || action === 'open') await ensureFullUi(true);
  if (action === 'open-bible' || action === 'open') focusMainWindow(true);
  if (action === 'analyze-current') {
    await showRibbonActivity('Определяем текущую страницу OneNote…', 'running');
  }
  await waitForCacheUi(45000);

  if (action === 'open') {
    await showOneNotePageLoading();
  }

  if (action === 'open-bible') {
    const target = mainWindow;
    if (!target || target.isDestroyed()) {
      throw new Error('Окно BibleNote недоступно.');
    }
    await target.webContents.executeJavaScript(
      'Promise.resolve(openBibleFromRibbon()).then(() => true)',
      true
    );
    focusMainWindow(true);
    return;
  }

  let currentPageTitle = '';
  if (action === 'analyze-current' || action === 'open') {
    const currentPageResponse = await fetchOneNoteRibbonRoute('current-page');
    const currentPageText = await currentPageResponse.text();
    let currentPageBody: any = {};
    try {
      currentPageBody = currentPageText ? JSON.parse(currentPageText) : {};
    } catch {
      currentPageBody = {};
    }
    if (!currentPageResponse.ok) {
      throw new Error(currentPageBody?.error || currentPageText || `HTTP ${currentPageResponse.status}`);
    }
    currentPageTitle = typeof currentPageBody?.currentPage?.title === 'string'
      ? currentPageBody.currentPage.title.trim()
      : '';
    if (action === 'analyze-current') {
      await showRibbonActivity(
        currentPageTitle
          ? `Синхронизация страницы «${currentPageTitle}»…`
          : 'Синхронизация текущей страницы OneNote…',
        'running'
      );
    } else {
      await showOneNotePageLoading(currentPageTitle);
    }
  }

  const route = action === 'open' ? 'open-current' : action;
  const response = await fetchOneNoteRibbonRoute(route);
  const text = await response.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    throw new Error(body?.error || text || `HTTP ${response.status}`);
  }

  if (action === 'open') {
    const pageId = typeof body?.currentPage?.id === 'string'
      ? body.currentPage.id
      : '';
    if (!pageId) throw new Error('BibleNote не вернул идентификатор текущей страницы.');
    const target = mainWindow;
    if (!target || target.isDestroyed()) {
      throw new Error('Окно BibleNote недоступно.');
    }
    const reusedExistingTab = await target.webContents.executeJavaScript(
      `Promise.resolve(openPage(${JSON.stringify(pageId)}, { clearTarget:true, highlightQuery:'' })).then(result => result?.reused === true)`,
      true
    );
    focusMainWindow(true);
    if (reusedExistingTab) return;
    if (body?.needsBackgroundSync === true) {
      await showRibbonActivity(
        currentPageTitle
          ? `Обновляем страницу «${currentPageTitle}» из OneNote…`
          : 'Обновляем текущую страницу из OneNote…',
        'running'
      );
      void refreshCurrentOneNotePageInBackground()
        .then(async () => {
          if (target.isDestroyed()) return;
          await target.webContents.executeJavaScript(
            `selectedPageId === ${JSON.stringify(pageId)} ? Promise.resolve(openPage(${JSON.stringify(pageId)}, { updateUrl:false, rememberHistory:false, clearTarget:true, highlightQuery:'' })).then(() => true) : true`,
            true
          );
          await showRibbonActivity(
            currentPageTitle
              ? `Страница «${currentPageTitle}» обновлена из OneNote.`
              : 'Текущая страница обновлена из OneNote.',
            'success'
          );
        })
        .catch(async error => {
          const message = error instanceof Error ? error.message : String(error);
          logStartup(`Background OneNote page refresh failed: ${error instanceof Error ? error.message : String(error)}`);
          await showRibbonActivity(`Не удалось обновить страницу из OneNote: ${message}`, 'error');
        });
    }
  } else if (action === 'analyze-current') {
    await showRibbonActivity(
      currentPageTitle
        ? `Страница «${currentPageTitle}» синхронизирована с BibleNote.`
        : 'Текущая страница OneNote синхронизирована с BibleNote.',
      'success'
    );
  }
}

function handleOneNoteRibbonAction(action: OneNoteRibbonAction): Promise<void> {
  if (action === 'open-bible' || action === 'open') return performOneNoteRibbonAction(action);
  return ribbonActionOperations.run(action, () => performOneNoteRibbonAction(action)).promise;
}

async function startControlServer(): Promise<void> {
  if (controlServer) return;
  controlServer = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? `127.0.0.1:${electronControlPort}`}`);
    const send = (status: number, value: unknown) => {
      response.writeHead(status, {
        'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff'
      });
      response.end(JSON.stringify(value));
    };

    if (url.pathname === '/protocol/status' && request.method === 'GET') {
      bibleProtocolStatus().then(status => send(200, status)).catch(error => send(500, { error:String(error) }));
      return;
    }
    if (url.pathname === '/protocol/register' && request.method === 'POST') {
      setBibleProtocolHandler(true).then(async () => send(200, await bibleProtocolStatus())).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/protocol/set' && request.method === 'POST') {
      const enabled = url.searchParams.get('enabled');
      if (enabled !== '0' && enabled !== '1') {
        send(400, { error:'enabled must be 0 or 1.' });
        return;
      }
      setBibleProtocolHandler(enabled === '1').then(async () => send(200, await bibleProtocolStatus())).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/biblenote/ensure' && request.method === 'POST') {
      ensureBibleNote().then(() => {
        send(200, { available:true, url:bibleNoteUrl });
      }).catch(error => {
        send(500, { available:false, error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/open-external' && request.method === 'POST') {
      const target = url.searchParams.get('url') || '';
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        send(400, { error:'Invalid external URL.' });
        return;
      }
      if (parsed.protocol !== 'https:' || !/(\.|^)microsoft\.com$/i.test(parsed.hostname)) {
        send(400, { error:'Only Microsoft sign-in pages are allowed.' });
        return;
      }
      shell.openExternal(parsed.toString()).then(() => {
        send(200, { opened:true });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/legacy-bible/status' && request.method === 'GET') {
      legacyBibleHandler.get().then(executable => {
        send(200, { available:Boolean(executable) });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if ((url.pathname === '/legacy-bible/open-chapter' || url.pathname === '/legacy-bible/open-verse') && request.method === 'POST') {
      let link: string;
      try {
        const createLink = url.pathname.endsWith('open-verse') ? legacyBibleVerseLink : legacyBibleChapterLink;
        link = createLink(JSON.parse(url.searchParams.get('ref') || 'null'));
      } catch {
        send(400, { error:'A valid Bible reference is required.' });
        return;
      }
      legacyBibleHandler.get().then(async executable => {
        if (!executable) {
          send(404, { error:'Старый BibleNote не найден на этом компьютере.' });
          return;
        }
        await openLegacyBibleChapter(executable, link);
        send(200, { opened:true });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/onenote/activate' && request.method === 'POST') {
      activateOneNoteWindow().then(activated => {
        send(200, { activated });
      }).catch(() => send(200, { activated:false }));
      return;
    }
    if (url.pathname === '/onenote/open-page' && request.method === 'POST') {
      const target = (url.searchParams.get('url') || '').trim();
      if (!target || target.length > 8192 || !/^onenote:/i.test(target)) {
        send(400, { error:'A valid OneNote page link is required.' });
        return;
      }
      shell.openExternal(target).then(() => {
        send(200, { opened:true });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/folder-page/open' && request.method === 'POST') {
      if (request.headers.origin) {
        send(403, { error:'Browser-originated file open requests are not allowed.' });
        return;
      }
      const requestedPath = (url.searchParams.get('path') || '').trim();
      let target = '';
      try {
        if (!requestedPath || requestedPath.length > 32_768 || !path.isAbsolute(requestedPath)) {
          throw new Error('A valid absolute file path is required.');
        }
        target = fs.realpathSync(requestedPath);
        if (!fs.statSync(target).isFile()) throw new Error('The original file is not available.');
      } catch (error) {
        send(400, { error:error instanceof Error ? error.message : String(error) });
        return;
      }
      if (url.searchParams.get('reveal') === '1') {
        shell.showItemInFolder(target);
        send(200, { opened:true, revealed:true });
        return;
      }
      shell.openPath(target).then(errorMessage => {
        if (errorMessage) send(500, { error:errorMessage });
        else send(200, { opened:true });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/folder-item/open' && request.method === 'POST') {
      if (request.headers.origin) {
        send(403, { error:'Browser-originated folder open requests are not allowed.' });
        return;
      }
      const requestedPath = (url.searchParams.get('path') || '').trim();
      let target = '';
      try {
        if (!requestedPath || requestedPath.length > 32_768 || !path.isAbsolute(requestedPath)) {
          throw new Error('A valid absolute folder path is required.');
        }
        target = fs.realpathSync(requestedPath);
        if (!fs.statSync(target).isDirectory()) throw new Error('The original folder is not available.');
      } catch (error) {
        send(400, { error:error instanceof Error ? error.message : String(error) });
        return;
      }
      shell.openPath(target).then(errorMessage => {
        if (errorMessage) send(500, { error:errorMessage });
        else send(200, { opened:true });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/select-folder' && request.method === 'POST') {
      const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const initialFolderPath = lastFolderPickerPath || app.getPath('desktop');
      const options = {
        title:'Выбор папки с заметками',
        buttonLabel:'Добавить эту папку',
        defaultPath:initialFolderPath,
        properties:['openDirectory'] as Array<'openDirectory'>
      };
      const selection = owner
        ? dialog.showOpenDialog(owner, options)
        : dialog.showOpenDialog(options);
      selection.then(result => {
        const resolved = resolveFolderSelection(result, initialFolderPath);
        if (resolved.folderPath) lastFolderPickerPath = resolved.folderPath;
        send(200, resolved);
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/select-file' && request.method === 'POST') {
      const kind = url.searchParams.get('kind');
      if (kind !== 'mybible-map' && kind !== 'mybible-footnotes') {
        send(400, { error:'Unknown file selection kind.' });
        return;
      }
      const isFootnotes = kind === 'mybible-footnotes';
      const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const options = {
        title:isFootnotes ? 'Выбор файла сносок MyBible' : 'Выбор карты расхождений',
        buttonLabel:isFootnotes ? 'Выбрать сноски' : 'Выбрать карту',
        defaultPath:(isFootnotes ? lastMyBibleFootnotesPath : lastMyBibleMapPath) || app.getPath('documents'),
        properties:['openFile'] as Array<'openFile'>,
        filters:isFootnotes ? [
          { name:'Сноски MyBible', extensions:['sqlite3'] },
          { name:'Все файлы', extensions:['*'] }
        ] : [
          { name:'Карта расхождений', extensions:['json'] },
          { name:'Все файлы', extensions:['*'] }
        ]
      };
      const selection = owner
        ? dialog.showOpenDialog(owner, options)
        : dialog.showOpenDialog(options);
      selection.then(result => {
        const filePath = result.canceled ? undefined : result.filePaths[0];
        if (filePath && isFootnotes) lastMyBibleFootnotesPath = filePath;
        if (filePath && !isFootnotes) lastMyBibleMapPath = filePath;
        send(200, { canceled:result.canceled || !filePath, filePath });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (url.pathname === '/onenote-integration/status' && request.method === 'GET') {
      oneNoteIntegrationStatus.get().then(result => {
        send(200, result);
      }).catch(error => {
        send(500, { available:true, error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (
      (url.pathname === '/onenote-integration/install'
        || url.pathname === '/onenote-integration/uninstall')
      && request.method === 'POST'
    ) {
      const action = url.pathname.endsWith('/install') ? 'install' : 'uninstall';
      runOneNoteRibbonRegistrar(action).then(result => {
        oneNoteIntegrationStatus.set(result);
        send(200, result);
      }).catch(error => {
        oneNoteIntegrationStatus.clear();
        send(500, { available:true, error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    const ribbonMatch = url.pathname.match(/^\/onenote-ribbon\/(open-bible|analyze-current|quick-analyze|open)$/);
    if (ribbonMatch && request.method === 'POST') {
      const action = ribbonMatch[1] as OneNoteRibbonAction;
      send(202, { accepted:true, action });
      void handleOneNoteRibbonAction(action).catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        logStartup(`OneNote Ribbon action ${action} failed: ${message}`);
        if (action === 'open-bible' || action === 'open') {
          focusMainWindow(true);
          void showRibbonActivity(`Команда OneNote не выполнена: ${message}`, 'error');
          if (action === 'open') void showOneNotePageLoadingError(message);
        } else if (action === 'analyze-current') {
          void showRibbonActivity(`Не удалось синхронизировать текущую страницу: ${message}`, 'error');
          if (!mainWindow) dialog.showErrorBox('BibleNote — синхронизация не выполнена', message);
        } else if (action === 'quick-analyze') {
          dialog.showErrorBox('BibleNote — распознавание не выполнено', message);
        }
      });
      return;
    }
    if (url.pathname === '/main/bible-action' && request.method === 'POST') {
      const action = url.searchParams.get('action');
      const rawRef = url.searchParams.get('ref');
      let ref: unknown;
      try {
        ref = rawRef ? JSON.parse(rawRef) : undefined;
      } catch {
        send(400, { error:'Invalid Bible reference.' });
        return;
      }
      if (!isMainBibleAction(action) || !ref || typeof ref !== 'object' || Array.isArray(ref)) {
        send(400, { error:'A valid Bible action and reference are required.' });
        return;
      }
      const target = mainWindow;
      if (!target || target.isDestroyed()) {
        send(503, { error:'The main BibleNote window is not available.' });
        return;
      }
      const script = mainBibleActionScript(action, ref as Record<string, unknown>);
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      target.webContents.executeJavaScript(script, true).then(() => {
        send(200, { opened:true, action });
      }).catch(error => {
        send(500, { error:error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    send(404, { error:'Not found.' });
  });
  const preferredPort = electronControlPort;
  try {
    const result = await listenOnLoopbackWithFallback(controlServer, preferredPort);
    electronControlPort = result.port;
    if (result.usedFallback) {
      logStartup(`electron control port ${preferredPort} already in use; using port=${electronControlPort}`);
    } else {
      logStartup(`electron control listening port=${electronControlPort}`);
    }
    controlServer.on('error', error => {
      logStartup(`electron control server error: ${error.message}`);
    });
  } catch (error) {
    controlServer = undefined;
    throw error;
  }
}

function focusMainWindow(forceForeground = false): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (forceForeground) mainWindow.setAlwaysOnTop(true);
  mainWindow.show();
  if (forceForeground) mainWindow.moveTop();
  mainWindow.focus();
  mainWindow.flashFrame(false);
  if (forceForeground) {
    const target = mainWindow;
    setTimeout(() => {
      if (target.isDestroyed()) return;
      target.setAlwaysOnTop(false);
      target.moveTop();
      target.focus();
      target.flashFrame(false);
    }, 250);
  }
}

async function waitForHttp(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await request(url);
      if (result.statusCode >= 200 && result.statusCode < 500) return;
      lastError = new Error(`HTTP ${result.statusCode}: ${result.body.slice(0, 300)}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function isBibleNoteHealthy(): Promise<boolean> {
  try {
    const result = await request(`${bibleNoteUrl}/api/VerseParsing/Health`);
    return result.statusCode === 200;
  } catch {
    return false;
  }
}

function existingPath(...parts: string[]): string | undefined {
  for (const candidate of parts) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function bibleNoteExecutablePath(): string | undefined {
  const executableName = process.platform === 'win32'
    ? 'BibleNote.Application.exe'
    : 'BibleNote.Application';
  const packagedPath = process.resourcesPath
    ? path.join(process.resourcesPath, 'BibleNote', executableName)
    : '';
  const devPath = path.resolve(__dirname, '..', '..', 'Api', 'Application', 'bin', 'Debug', 'net10.0', executableName);
  const releasePath = path.resolve(__dirname, '..', '..', 'Api', 'Application', 'bin', 'Release', 'net10.0', executableName);
  const legacyDevPath = path.resolve(__dirname, '..', '..', 'BibleNote', 'Application', 'bin', 'Debug', 'net10.0', executableName);
  const legacyReleasePath = path.resolve(__dirname, '..', '..', 'BibleNote', 'Application', 'bin', 'Release', 'net10.0', executableName);
  return existingPath(
    process.env.BIBLENOTE_EXE_PATH ?? '',
    packagedPath,
    releasePath,
    devPath,
    legacyReleasePath,
    legacyDevPath
  );
}

function nodeExecutablePath(): string {
  // On macOS the packaged Electron executable can run ordinary Node scripts.
  // This avoids shipping a second Node runtime inside the application bundle.
  if (app.isPackaged && process.platform === 'darwin') return process.execPath;
  const packagedPath = process.resourcesPath
    ? path.join(process.resourcesPath, 'node', 'node.exe')
    : '';
  return existingPath(process.env.NODE_EXE_PATH ?? '', packagedPath, 'node') ?? 'node';
}

function cacheUiScriptPath(): string {
  return path.join(__dirname, 'cache-ui.js');
}

function ribbonWorkerScriptPath(): string {
  return path.join(__dirname, 'ribbon-worker.js');
}

function appIconPath(): string {
  const iconName = process.platform === 'win32' ? 'biblenote.ico' : 'biblenote-icon.png';
  return path.resolve(__dirname, '..', 'assets', iconName);
}

function seedPackagedBibleModules(): void {
  if (!app.isPackaged || !process.resourcesPath) return;

  const sourceRoot = path.join(process.resourcesPath, 'BibleNote', 'Modules');
  let dataRoot: string;
  if (process.env.BIBLENOTE_DATA_DIR) {
    dataRoot = process.env.BIBLENOTE_DATA_DIR;
  } else if (process.platform === 'win32') {
    dataRoot = path.join(process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'), 'BibleNote');
  } else {
    return;
  }

  for (const moduleName of seedBundledBibleModules(sourceRoot, path.join(dataRoot, 'Modules'))) {
    logStartup(`seeded bundled Bible module ${moduleName}`);
  }
}

function startBibleNote(): void {
  const exe = bibleNoteExecutablePath();
  const env = {
    ...process.env,
    ASPNETCORE_ENVIRONMENT: exe ? 'Production' : process.env.ASPNETCORE_ENVIRONMENT ?? 'Development',
    BIBLENOTE_API_URL: bibleNoteUrl
  };
  if (exe) {
    logStartup(`starting BibleNote API exe=${exe}`);
    bibleNoteProcess = spawn(exe, ['--urls', bibleNoteUrl], {
      cwd: path.dirname(exe),
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    bibleNoteProcess.stdout?.on('data', chunk => rememberUiLog(`[biblenote] ${chunk}`));
    bibleNoteProcess.stderr?.on('data', chunk => rememberUiLog(`[biblenote] ${chunk}`));
    bibleNoteProcess.on('error', error => logStartup(`BibleNote API process error: ${error.message}`));
    bibleNoteProcess.on('exit', (code, signal) => logStartup(`BibleNote API process exited code=${code ?? 'null'} signal=${signal ?? 'null'}`));
    return;
  }

  const projectDir = path.resolve(__dirname, '..', '..', 'BibleNote', 'Application');
  logStartup(`starting BibleNote API via dotnet cwd=${projectDir}`);
  bibleNoteProcess = spawn('dotnet', ['run', '--no-build', '--launch-profile', 'Application', '--', '--urls', bibleNoteUrl], {
    cwd: projectDir,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  bibleNoteProcess.stdout?.on('data', chunk => rememberUiLog(`[biblenote] ${chunk}`));
  bibleNoteProcess.stderr?.on('data', chunk => rememberUiLog(`[biblenote] ${chunk}`));
  bibleNoteProcess.on('error', error => logStartup(`BibleNote API process error: ${error.message}`));
  bibleNoteProcess.on('exit', (code, signal) => logStartup(`BibleNote API process exited code=${code ?? 'null'} signal=${signal ?? 'null'}`));
}

async function ensureBibleNote(): Promise<void> {
  if (await isBibleNoteHealthy()) return;
  if (!bibleNoteEnsurePromise) {
    bibleNoteEnsurePromise = (async () => {
      startBibleNote();
      await waitForHttp(`${bibleNoteUrl}/api/VerseParsing/Health`, 30000);
    })().finally(() => {
      bibleNoteEnsurePromise = undefined;
    });
  }
  await bibleNoteEnsurePromise;
}

function rememberUiLog(chunk: Buffer | string): void {
  const text = chunk.toString();
  uiProcessLog = `${uiProcessLog}${text}`.slice(-4000);
  if (startupLogPath) {
    try {
      fs.appendFileSync(startupLogPath, text, 'utf8');
    } catch {
      // Ignore logging failures.
    }
  }
}

function startBibleNoteInBackground(): void {
  ensureBibleNote().catch(error => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    console.warn(`BibleNote did not become ready in the background: ${message}`);
  });
}

function startCacheUiProcess(): void {
  if (uiProcess && uiProcessExit === undefined) return;
  uiProcessExit = undefined;
  const uiScript = cacheUiScriptPath();
  const uiArgs = [uiScript, '--port', String(uiPort)];
  if (process.env.ONENOTE_CACHE_DB) {
    uiArgs.push('--db', process.env.ONENOTE_CACHE_DB);
  }
  uiProcess = spawn(nodeExecutablePath(), uiArgs, {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      BIBLENOTE_API_URL: bibleNoteUrl,
      BIBLENOTE_EXE_PATH: bibleNoteExecutablePath() ?? '',
      ONENOTE_ELECTRON_CONTROL_URL: `http://127.0.0.1:${electronControlPort}`,
      ONENOTE_STARTUP_TIMING: '1',
      ONENOTE_CACHE_DEFER_INIT: '1',
      ONENOTE_STARTUP_LOG: startupLogPath,
      ...(app.isPackaged && process.platform === 'darwin' ? { ELECTRON_RUN_AS_NODE: '1' } : {})
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  uiProcess.stdout?.on('data', rememberUiLog);
  uiProcess.stderr?.on('data', rememberUiLog);
  uiProcess.on('exit', (code, signal) => {
    uiProcessExit = { code, signal };
    logStartup(`cache ui process exited code=${code ?? 'null'} signal=${signal ?? 'null'}`);
  });
}

function runRibbonWorker(action: 'analyze-current'): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const args = [ribbonWorkerScriptPath(), '--action', action];
    if (process.env.ONENOTE_CACHE_DB) args.push('--db', process.env.ONENOTE_CACHE_DB);
    const child = spawn(nodeExecutablePath(), args, {
      cwd:path.resolve(__dirname, '..'),
      env:{
        ...process.env,
        BIBLENOTE_API_URL:bibleNoteUrl,
        BIBLENOTE_EXE_PATH:bibleNoteExecutablePath() ?? '',
        ONENOTE_ELECTRON_CONTROL_URL:`http://127.0.0.1:${electronControlPort}`,
        ...(app.isPackaged && process.platform === 'darwin' ? { ELECTRON_RUN_AS_NODE:'1' } : {})
      },
      windowsHide:true,
      stdio:['ignore', 'pipe', 'pipe']
    });
    ribbonWorkerProcess = child;
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => {
      stdout = `${stdout}${chunk.toString()}`.slice(-1024 * 1024);
    });
    child.stderr?.on('data', chunk => {
      stderr = `${stderr}${chunk.toString()}`.slice(-1024 * 1024);
    });
    child.on('error', reject);
    child.on('exit', code => {
      if (ribbonWorkerProcess === child) ribbonWorkerProcess = undefined;
      if (code !== 0) {
        reject(new Error((stderr || stdout || `Ribbon worker exited with code ${code ?? 'null'}.`).trim()));
        return;
      }
      const line = stdout.split(/\r?\n/).find(value => value.startsWith('BIBLENOTE_RIBBON_RESULT='));
      if (!line) {
        reject(new Error('Ribbon worker did not return a result.'));
        return;
      }
      try {
        resolve(JSON.parse(line.slice('BIBLENOTE_RIBBON_RESULT='.length)) as Record<string, unknown>);
      } catch (error) {
        reject(new Error(`Ribbon worker returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  });
}

async function waitForCacheUi(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (uiProcessExit) {
      throw new Error(`Cache UI process exited with code ${uiProcessExit.code ?? 'null'} signal ${uiProcessExit.signal ?? 'null'}.\n${uiProcessLog}`);
    }
    try {
      const result = await request(`http://127.0.0.1:${uiPort}/`);
      if (result.statusCode >= 200 && result.statusCode < 500) return;
      lastError = new Error(`HTTP ${result.statusCode}: ${result.body.slice(0, 300)}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const suffix = uiProcessLog ? `\n\nCache UI log:\n${uiProcessLog}` : '';
  throw lastError instanceof Error ? new Error(`${lastError.message}${suffix}`) : new Error(`${String(lastError)}${suffix}`);
}

async function waitForCacheReady(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await request(uiUrl('/api/startup'));
      const body = result.body ? JSON.parse(result.body) as { ready?: boolean; error?: string } : {};
      if (result.statusCode === 200 && body.ready === true) return;
      if (body.error) throw new Error(body.error);
      lastError = new Error('Local cache is starting.');
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function loadingHtml(): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>BibleNote</title>
  <style>
    body { margin: 0; height: 100vh; display: grid; place-items: center; background: #151216; color: #f4edf0; font-family: "Segoe UI", sans-serif; }
    main { display: grid; gap: 10px; text-align: center; }
    .spinner { width: 34px; height: 34px; margin: 0 auto; border: 3px solid #4b3d46; border-top-color: #8b5cf6; border-radius: 50%; animation: spin 900ms linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body><main><div class="spinner"></div><div>Starting BibleNote...</div></main></body>
</html>`;
}

function installApplicationMenu(): void {
  const menu = Menu.getApplicationMenu();
  if (!menu || menu.items.some(item => item.id === 'biblenote-help')) return;

  menu.append(new MenuItem({
    id: 'biblenote-help',
    label: 'Help',
    submenu: [
      {
        id: 'biblenote-about',
        label: 'About BibleNote',
        click: () => {
          void dialog.showMessageBox({
            type: 'info',
            title: 'About BibleNote',
            message: `BibleNote ${app.getVersion()}`,
            detail: 'Desktop and OneNote cache application.',
            buttons: ['OK']
          });
        }
      }
    ]
  }));
  Menu.setApplicationMenu(menu);
}

function createBrowserWindow(show = true): BrowserWindow {
  const window = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    show,
    title: 'BibleNote',
    icon: appIconPath(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  window.webContents.on('render-process-gone', (_event, details) => {
    logStartup(`renderer process gone reason=${details.reason} exitCode=${details.exitCode}`);
    if (mainWindow === window) void recoverRenderer(`renderer-${details.reason}`);
  });
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    logStartup(`main ui load failed code=${errorCode} description=${errorDescription} url=${validatedUrl}`);
    if (mainWindow === window) void recoverRenderer(`load-failed-${errorCode}`);
  });
  window.on('unresponsive', () => {
    logStartup('renderer became unresponsive');
    if (mainWindow !== window) return;
    if (rendererUnresponsiveTimer) clearTimeout(rendererUnresponsiveTimer);
    rendererUnresponsiveTimer = setTimeout(() => {
      rendererUnresponsiveTimer = undefined;
      if (mainWindow === window) void recoverRenderer('unresponsive-timeout');
    }, 10_000);
  });
  window.on('responsive', () => {
    logStartup('renderer became responsive');
    if (rendererUnresponsiveTimer) {
      clearTimeout(rendererUnresponsiveTimer);
      rendererUnresponsiveTimer = undefined;
    }
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined;
  });

  return window;
}

function createBiblePopupWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width:720,
    height:520,
    minWidth:440,
    minHeight:300,
    show:false,
    autoHideMenuBar:true,
    title:'Библейский текст',
    icon:appIconPath(),
    backgroundColor:'#18171c',
    webPreferences: {
      contextIsolation:true,
      nodeIntegration:false,
      sandbox:true
    }
  });

  window.webContents.setWindowOpenHandler(() => ({ action:'deny' }));
  window.on('closed', () => {
    if (biblePopupWindow === window) biblePopupWindow = undefined;
  });
  return window;
}

async function showLoadingPage(window: BrowserWindow): Promise<void> {
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(loadingHtml())}`);
}

function startRendererHealthMonitor(): void {
  if (rendererHealthTimer) return;
  rendererHealthTimer = setInterval(() => {
    void (async () => {
      const window = mainWindow;
      if (isQuitting || rendererRecoveryPromise || !window || window.isDestroyed()) return;
      if (!window.webContents.getURL().startsWith(uiUrl('/'))) return;

      try {
        const healthy = await Promise.race([
          window.webContents.executeJavaScript(
            `document.readyState === 'complete' && Boolean(document.getElementById('syncState'))`,
            true
          ),
          new Promise<boolean>((_resolve, reject) => {
            setTimeout(() => reject(new Error('renderer health check timed out')), 5_000);
          })
        ]);
        if (!healthy) throw new Error('renderer UI marker is missing');
        rendererHealthFailures = 0;
      } catch (error) {
        if (window !== mainWindow || isQuitting) return;
        rendererHealthFailures++;
        const message = error instanceof Error ? error.message : String(error);
        logStartup(`renderer health check failed count=${rendererHealthFailures}: ${message}`);
        if (rendererHealthFailures >= 2) void recoverRenderer('health-check');
      }
    })();
  }, 15_000);
}

async function recoverRenderer(reason: string): Promise<void> {
  if (isQuitting) return;
  if (rendererRecoveryPromise) return rendererRecoveryPromise;

  const now = Date.now();
  rendererRecoveryAttempts = rendererRecoveryAttempts.filter(attempt => now - attempt < 60_000);
  if (rendererRecoveryAttempts.length >= 3) {
    logStartup(`renderer recovery suppressed after ${rendererRecoveryAttempts.length} attempts in 60s reason=${reason}`);
    dialog.showErrorBox(
      'BibleNote could not restore its window',
      'The interface failed repeatedly. The background cache process is still running; open http://127.0.0.1:4312/ in a browser.'
    );
    return;
  }
  rendererRecoveryAttempts.push(now);

  rendererRecoveryPromise = (async () => {
    const oldWindow = mainWindow;
    const previousUrl = oldWindow && !oldWindow.isDestroyed()
      ? oldWindow.webContents.getURL()
      : '';
    const targetUrl = previousUrl.startsWith(uiUrl('/')) ? previousUrl : uiUrl('/');
    logStartup(`renderer recovery start reason=${reason} target=${targetUrl}`);

    const replacement = createBrowserWindow();
    mainWindow = replacement;
    await showLoadingPage(replacement);
    await waitForCacheUi(15_000);
    await replacement.loadURL(targetUrl);
    rendererHealthFailures = 0;
    logStartup('renderer recovery complete');

    if (oldWindow && oldWindow !== replacement && !oldWindow.isDestroyed()) {
      oldWindow.destroy();
    }
  })().catch(error => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    logStartup(`renderer recovery failed: ${message}`);
    dialog.showErrorBox('BibleNote failed to restore its window', message);
  }).finally(() => {
    rendererRecoveryPromise = undefined;
  });

  return rendererRecoveryPromise;
}

async function initializeApplication(): Promise<void> {
  startupLogPath = path.join(app.getPath('userData'), 'startup.log');
  try {
    fs.mkdirSync(path.dirname(startupLogPath), { recursive: true });
    fs.writeFileSync(startupLogPath, `${new Date().toISOString()} startup log\n`, 'utf8');
  } catch {
    startupLogPath = '';
  }
  logStartup(`application ready electron=${process.versions.electron} mainCodeAt=+${mainCodeStartedAt - startupStartedAt}ms clock=${launcherStartedAt > 0 ? 'launcher' : 'node-time-origin'}`);
  process.env.BIBLENOTE_API_URL = bibleNoteUrl;
  if (process.platform === 'darwin' && !process.env.BIBLENOTE_DATA_DIR) {
    process.env.BIBLENOTE_DATA_DIR = app.getPath('userData');
  }
  try {
    seedPackagedBibleModules();
  } catch (error) {
    logStartup(`Failed to install bundled Bible modules: ${String(error)}`);
  }
  installApplicationMenu();
  await startControlServer();
  void legacyBibleHandler.get().catch(error => logStartup(`Legacy BibleNote discovery failed: ${String(error)}`));
}

let startupIntegrationPromise: Promise<unknown> | undefined;
function refreshStartupIntegration(): void {
  if (startupIntegrationPromise) return;
  startupIntegrationPromise = Promise.all([
    bibleProtocolStatus().then(status => logStartup(`bible protocol status registered=${status.registered} officeTrusted=${status.officeTrusted}`)),
    oneNoteIntegrationStatus.get().then(async status => {
      if (status.enabled === true) oneNoteIntegrationStatus.set(await runOneNoteRibbonRegistrar('configure'));
      return undefined;
    })
  ]).catch(error => logStartup(`Startup integration refresh failed: ${error instanceof Error ? error.message : String(error)}`));
}

async function ensureFullUi(show: boolean, initialUrl = uiUrl('/')): Promise<void> {
  if (fullUiEnsurePromise) {
    await fullUiEnsurePromise;
    if (show) focusMainWindow(true);
    return;
  }

  fullUiEnsurePromise = (async () => {
    mainWindow = createBrowserWindow(show);
    startRendererHealthMonitor();
    logStartup('browser window created');

    const loadingPage = showLoadingPage(mainWindow);
    startCacheUiProcess();
    logStartup('cache ui process spawned');
    await loadingPage;
    logStartup('loading page shown');
    startBibleNoteInBackground();
    logStartup('BibleNote background startup requested');
    await waitForCacheUi(45000);
    logStartup('cache ui http ready');

    await mainWindow.loadURL(initialUrl);
    logStartup('main ui loaded');
    await waitForCacheReady(45_000);
    logStartup('main ui cache ready');
    if (show) focusMainWindow(true);
    // Wait for the initial notes view before starting optional registry/.NET work.
    void mainWindow.webContents.executeJavaScript(
      `typeof bibleNoteInitialization === 'undefined' ? null : bibleNoteInitialization`
    ).then(() => {
      logStartup('initial view ready');
      refreshStartupIntegration();
    }).catch(error => logStartup(`Initial view readiness failed: ${String(error)}`));
  })().catch(error => {
    fullUiEnsurePromise = undefined;
    throw error;
  });

  await fullUiEnsurePromise;
}

async function startApplication(): Promise<void> {
  // Office may retain an old command containing --open-legacy-bible-link.
  // The current Windows setting takes precedence over that cached argument.
  if (pendingBibleLink && usesLegacyBibleProtocolHandler()) {
    await forwardBibleLinkToLegacy(pendingBibleLink);
    app.quit();
    return;
  }
  await initializeApplication();
  applicationInitialized = true;
  const firstBibleLink = pendingBibleLink;
  pendingBibleLink = undefined;
  const firstRibbonAction = pendingOneNoteRibbonAction;
  pendingOneNoteRibbonAction = undefined;

  if (firstRibbonAction === 'quick-analyze' || firstRibbonAction === 'analyze-current') {
    try {
      await handleOneNoteRibbonAction(firstRibbonAction);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logStartup(`startup OneNote Ribbon action ${firstRibbonAction} failed: ${message}`);
      dialog.showErrorBox(
        'BibleNote — команда OneNote не выполнена',
        firstRibbonAction === 'quick-analyze'
          ? `Не удалось распознать библейские ссылки.\n\n${message}`
          : `Не удалось синхронизировать текущую страницу.\n\n${message}`
      );
    }
    return;
  }

  if (firstBibleLink) {
    await openBibleLink(firstBibleLink);
  } else {
    await ensureFullUi(true);
  }
  if (firstRibbonAction) {
    await handleOneNoteRibbonAction(firstRibbonAction).catch(async error => {
      const message = error instanceof Error ? error.message : String(error);
      logStartup(`startup OneNote Ribbon action ${firstRibbonAction} failed: ${message}`);
      if (firstRibbonAction === 'open-bible' || firstRibbonAction === 'open') {
        await showRibbonActivity(`Команда OneNote не выполнена: ${message}`, 'error');
        if (firstRibbonAction === 'open') await showOneNotePageLoadingError(message);
      }
    });
  }
}

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (rendererUnresponsiveTimer) {
    clearTimeout(rendererUnresponsiveTimer);
    rendererUnresponsiveTimer = undefined;
  }
  if (rendererHealthTimer) {
    clearInterval(rendererHealthTimer);
    rendererHealthTimer = undefined;
  }
  controlServer?.close();
  if (uiProcess && !uiProcess.killed) {
    uiProcess.kill();
  }
  if (ribbonWorkerProcess && !ribbonWorkerProcess.killed) {
    ribbonWorkerProcess.kill();
  }
  if (bibleNoteProcess && !bibleNoteProcess.killed) {
    bibleNoteProcess.kill();
  }
});

app.on('child-process-gone', (_event, details) => {
  logStartup(`electron child process gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`);
  if (!isQuitting && mainWindow && details.type === 'GPU' && details.reason !== 'clean-exit') {
    void recoverRenderer(`gpu-${details.reason}`);
  }
});

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const bibleLink = findBibleProtocolArg(argv);
    const ribbonAction = findOneNoteRibbonAction(argv);
    if (bibleLink) {
      openBibleLink(bibleLink).catch(error => {
        const message = error instanceof Error ? error.stack ?? error.message : String(error);
        dialog.showErrorBox('BibleNote failed to open Bible link', message);
      });
    } else if (ribbonAction) {
      handleOneNoteRibbonAction(ribbonAction).catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        logStartup(`second-instance OneNote Ribbon action ${ribbonAction} failed: ${message}`);
        if (ribbonAction === 'open-bible' || ribbonAction === 'open') {
          focusMainWindow(true);
          void showRibbonActivity(`Команда OneNote не выполнена: ${message}`, 'error');
          if (ribbonAction === 'open') void showOneNotePageLoadingError(message);
        } else if (ribbonAction === 'analyze-current') {
          if (mainWindow) void showRibbonActivity(`Не удалось синхронизировать текущую страницу: ${message}`, 'error');
          else dialog.showErrorBox('BibleNote — синхронизация не выполнена', message);
        } else {
          dialog.showErrorBox('BibleNote — распознавание не выполнено', message);
        }
      });
    } else {
      void ensureFullUi(true).catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        dialog.showErrorBox('BibleNote failed to open', message);
      });
    }
  });
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  if (/^(?:bnVerse|isbtBibleVerse):/i.test(url)) {
    if (!applicationInitialized) {
      pendingBibleLink = url;
      return;
    }
    openBibleLink(url).catch(error => {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      dialog.showErrorBox('BibleNote failed to open Bible link', message);
    });
  }
});

if (singleInstanceLock) {
  app.whenReady()
    .then(startApplication)
    .catch(error => {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      dialog.showErrorBox('BibleNote failed to start', message);
      app.quit();
    });
}

import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  net,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type DesktopCapturerSource,
} from 'electron';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Activity, DesktopAppInfo } from '@nexplay/shared';
import { IpcChannels as CH } from '@nexplay/shared';
import {
  parseWindowState,
  serializeWindowState,
  isPositionVisible,
  DEFAULT_WINDOW_STATE,
  type WindowState,
} from './windowState.js';
import { checkForUpdatesNow, initAutoUpdater } from './updater.js';
import { externalWebUrl, findDeepLink, isAllowedPermission } from './policy.js';
import {
  DEFAULT_DESKTOP_SETTINGS,
  HIDDEN_LAUNCH_ARGUMENT,
  parseDesktopSettings,
  sanitizeSettingsPatch,
  shouldHideOnClose,
  shouldStartHidden,
  type DesktopSettings,
} from './settings.js';

// windows-media-sessions calcula o caminho do próprio backend nativo relativo
// a onde o módulo foi carregado — no build empacotado, isso caiu certo
// (dentro de app.asar.unpacked, resolvido via require() real desde que
// marcamos o pacote como external no tsup), mas ainda assim o handshake
// inicial deu timeout num teste real. O próprio pacote documenta essa
// variável de ambiente como escape hatch exatamente pra esse cenário — usamos
// process.resourcesPath (API confiável do Electron pra achar a pasta de
// recursos do app empacotado) em vez de depender da autodetecção da lib.
// Precisa ser setada ANTES do módulo ser importado, por isso o import de
// activity.js vira dinâmico lá embaixo em vez de estático aqui no topo.
if (app.isPackaged) {
  process.env.WINDOWS_MEDIA_SESSIONS_BACKEND = path.join(
    process.resourcesPath,
    'app.asar.unpacked',
    'node_modules',
    'windows-media-sessions',
    'bin',
    'win-x64',
    'windows-media-sessions-backend.exe',
  );
}

// O log de inicialização fica na pasta de dados do app, a mesma que "Configurações > Sobre > Abrir
// pasta de logs" abre (junto com o updater.log). Se a pasta não puder ser resolvida, cai no TEMP.
function startupLogPath(): string {
  try {
    return path.join(app.getPath('userData'), 'startup-debug.log');
  } catch {
    return path.join(process.env.TEMP || process.env.TMP || '.', 'nexplay-startup-debug.log');
  }
}

function debugLog(line: string): void {
  try {
    appendFileSync(startupLogPath(), `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch (error) {
    try {
      appendFileSync(
        path.join('.', 'nexplay-startup-debug-fallback.log'),
        `[${new Date().toISOString()}] ${line} (primary log failed: ${String(error)})\n`,
        'utf8',
      );
    } catch {
      // diagnóstico best-effort, não pode travar o boot
    }
  }
}

process.on('uncaughtException', (error) => {
  debugLog(`uncaughtException: ${error.stack || error.message}`);
});
process.on('unhandledRejection', (reason) => {
  debugLog(`unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
});
debugLog('main.ts module start');

interface DesktopConfig {
  appUrl: string;
}

type PickerShareQuality = '720p30' | '720p60' | '1080p60';

interface CaptureChoice {
  source: DesktopCapturerSource;
  quality: PickerShareQuality;
  shareAudio: boolean;
}

interface ArmedCapture extends CaptureChoice {
  armedAt: number;
}

const PRE_ARM_TTL_MS = 15_000;

interface PendingCapture {
  window: BrowserWindow;
  sources: DesktopCapturerSource[];
  resolve: (choice: CaptureChoice | null) => void;
}

let mainWindow: BrowserWindow | null = null;
// Ícone na bandeja do sistema: com ele o X da janela só esconde o app (ele segue rodando, com a call e as
// notificações), e é por ele que se abre a janela de novo ou se encerra de vez. Enquanto for null (a bandeja
// não pôde ser criada) o X fecha o app normalmente, para nunca deixar o app rodando sem jeito de reabrir.
let tray: Tray | null = null;
// Ligado assim que o app começa a encerrar (menu da bandeja, atualização, desligar o Windows): daí em diante
// o X deixa de esconder e as janelas fecham de verdade.
let isQuitting = false;
// A janela foi escondida na bandeja de propósito: uma abertura atrasada (fim da tela de abertura) não pode reabri-la.
let hiddenToTray = false;
// Preferências do app (Configurações > Aplicativo): fechar minimiza para a bandeja, iniciar com o Windows, iniciar minimizado.
let desktopSettings: DesktopSettings = { ...DEFAULT_DESKTOP_SETTINGS };
let pendingCapture: PendingCapture | null = null;
let stopActivityMonitor: (() => void) | null = null;
// A detecção roda e já pode publicar a primeira atividade (ex.: alguém que
// já estava com o Spotify tocando antes mesmo da janela abrir) antes do
// React montar e registrar o listener de IPC — esse push inicial se perderia
// no ar. Guardar aqui permite o renderer puxar o valor atual assim que
// estiver pronto, em vez de depender só do push de mudanças futuras.
let currentActivity: Activity | null = null;
// Fonte já escolhida pelo usuário via o botão "Compartilhar tela" do app (fluxo
// proativo, ver share-picker:open) — quando presente, o handler de getDisplayMedia
// a usa direto em vez de abrir o picker de novo reagindo à chamada do navegador.
let preArmedCapture: ArmedCapture | null = null;

// Sem isso, o Electron deriva o nome do app do "name" do package.json
// (@nexplay/desktop), e usa isso pra montar o caminho de userData —
// resultando numa pasta "@nexplay\desktop" em vez de "NexPlay".
app.setName('NexPlay');
debugLog('after setName');

app.enableSandbox();
debugLog('after enableSandbox');

const hasSingleInstanceLock = app.requestSingleInstanceLock();
debugLog(`hasSingleInstanceLock=${hasSingleInstanceLock}`);
if (!hasSingleInstanceLock) {
  debugLog('quitting: no single instance lock');
  app.quit();
}

function readConfiguredUrl(): URL {
  const developmentUrl = process.env.NEXPLAY_APP_URL;
  if (!app.isPackaged && developmentUrl) return new URL(developmentUrl);

  const configPath = path.join(process.resourcesPath, 'desktop-config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
  return new URL(config.appUrl);
}

function isAllowedAppUrl(candidate: string, appOrigin: string): boolean {
  try {
    return new URL(candidate).origin === appOrigin;
  } catch {
    return false;
  }
}

function isAllowedPermissionOrigin(appOrigin: string, ...candidates: Array<string | undefined>): boolean {
  return candidates.some((candidate) => candidate && isAllowedAppUrl(candidate, appOrigin));
}

function finishCapture(choice: CaptureChoice | null): void {
  const capture = pendingCapture;
  if (!capture) return;
  pendingCapture = null;
  if (!capture.window.isDestroyed()) capture.window.close();
  capture.resolve(choice);
}

function installPickerIpc(): void {
  ipcMain.handle('capture-picker:list', (event) => {
    const capture = pendingCapture;
    if (!capture || event.sender.id !== capture.window.webContents.id) return [];
    return capture.sources.map((source) => ({
      id: source.id,
      name: source.name,
      thumbnail: source.thumbnail.toDataURL(),
      kind: source.id.startsWith('screen:') ? 'screen' : 'window',
    }));
  });

  ipcMain.handle('capture-picker:choose', (event, sourceId: unknown, quality: unknown, shareAudio: unknown) => {
    const capture = pendingCapture;
    if (
      !capture ||
      event.sender.id !== capture.window.webContents.id ||
      typeof sourceId !== 'string' ||
      typeof quality !== 'string'
    ) {
      return;
    }
    const source = capture.sources.find((candidate) => candidate.id === sourceId);
    finishCapture(source ? { source, quality: quality as PickerShareQuality, shareAudio: Boolean(shareAudio) } : null);
  });

  ipcMain.handle('capture-picker:cancel', (event) => {
    if (pendingCapture && event.sender.id === pendingCapture.window.webContents.id) {
      finishCapture(null);
    }
  });

  // CSS zoom deixa espaço vazio em layouts full-bleed (100vw/100vh calculado
  // antes do fator aplicar); o zoom nativo do Chromium (o mesmo do Ctrl+scroll)
  // recalcula as unidades de viewport corretamente, sem esse problema.
  ipcMain.on('set-zoom-factor', (event, factor: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0 || factor > 3) return;
    mainWindow.webContents.setZoomFactor(factor);
  });

  ipcMain.on('window:action', (event, action: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'toggle-maximize') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
    else if (action === 'close') mainWindow.close();
  });

  ipcMain.handle('share-picker:open', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: false,
    });
    const choice = await chooseCaptureSource(sources);
    if (!choice) return null;
    preArmedCapture = { ...choice, armedAt: Date.now() };
    return { quality: choice.quality, shareAudio: choice.shareAudio };
  });

  ipcMain.handle('window:set-fullscreen', (event, enabled: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || typeof enabled !== 'boolean') return false;
    debugLog(`native fullscreen requested enabled=${enabled}`);
    mainWindow.setFullScreen(enabled);
    return enabled;
  });

  ipcMain.handle('window:get-fullscreen', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    return mainWindow.isFullScreen();
  });

  ipcMain.handle(CH.window.getMaximized, (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    return mainWindow.isMaximized();
  });

  ipcMain.handle('media:get-access-status', (event, mediaType: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return 'unknown';
    if (mediaType !== 'camera' && mediaType !== 'microphone') return 'unknown';
    try {
      return systemPreferences.getMediaAccessStatus(mediaType);
    } catch (error) {
      debugLog(`getMediaAccessStatus failed mediaType=${mediaType}: ${String(error)}`);
      return 'unknown';
    }
  });

  ipcMain.handle('media:open-settings', async (event, mediaType: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    if (mediaType !== 'camera' && mediaType !== 'microphone') return false;
    if (process.platform !== 'win32') return false;
    const settingsUrl = mediaType === 'camera'
      ? 'ms-settings:privacy-webcam'
      : 'ms-settings:privacy-microphone';
    await shell.openExternal(settingsUrl);
    return true;
  });

  // Configurações > Sobre: verificar atualização na hora e abrir a pasta que guarda o log dela.
  ipcMain.handle('app:check-updates', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return { status: 'unavailable', message: 'Não foi possível verificar agora.' };
    return checkForUpdatesNow();
  });

  ipcMain.handle('app:open-logs', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    // shell.openPath devolve '' quando abriu e a mensagem de erro quando não abriu.
    return (await shell.openPath(app.getPath('userData'))) === '';
  });

  ipcMain.handle('activity:get-current', (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    return currentActivity;
  });

  // --- Novos na reescrita (Fase 1): áreas que o DiscordNative expõe e o NexPlay ainda não tinha ---
  const fromMain = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean =>
    event.sender === mainWindow?.webContents;

  ipcMain.handle(CH.app.getInfo, (event): DesktopAppInfo | null => {
    if (!fromMain(event)) return null;
    return {
      appVersion: app.getVersion(),
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
      platform: process.platform,
      arch: process.arch,
    };
  });

  // getPath restrito a nomes seguros (não expõe caminho arbitrário ao renderer).
  const ALLOWED_PATHS = new Set(['userData', 'downloads', 'documents', 'desktop', 'temp', 'home', 'logs']);
  ipcMain.handle(CH.app.getPath, (event, name: unknown): string => {
    if (!fromMain(event) || typeof name !== 'string' || !ALLOWED_PATHS.has(name)) return '';
    try {
      return app.getPath(name as Parameters<typeof app.getPath>[0]);
    } catch {
      return '';
    }
  });

  ipcMain.on(CH.app.relaunch, (event) => {
    if (!fromMain(event)) return;
    app.relaunch();
    app.exit(0);
  });

  // Área de transferência nativa — resolve de vez o CLIPBOARD_COPY_DESKTOP (a
  // permissão clipboard-write da web fica negada no Electron; aqui é nativo).
  // `await` cobre as duas formas do tipo (no main process é síncrono; os tipos
  // desta versão, com lib DOM, expõem a forma assíncrona modelada na W3C).
  ipcMain.handle(CH.clipboard.copy, async (event, text: unknown): Promise<boolean> => {
    if (!fromMain(event) || typeof text !== 'string') return false;
    await clipboard.writeText(text);
    return true;
  });
  ipcMain.handle(CH.clipboard.read, async (event): Promise<string> => {
    if (!fromMain(event)) return '';
    return await clipboard.readText();
  });

  // Armazenamento seguro de segredos (DPAPI no Windows), como o DiscordNative.safeStorage.
  ipcMain.handle(CH.safeStorage.isAvailable, (event): boolean => {
    if (!fromMain(event)) return false;
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  });
  ipcMain.handle(CH.safeStorage.encrypt, (event, plain: unknown): string => {
    if (!fromMain(event) || typeof plain !== 'string' || !safeStorage.isEncryptionAvailable()) return '';
    return safeStorage.encryptString(plain).toString('base64');
  });
  ipcMain.handle(CH.safeStorage.decrypt, (event, base64: unknown): string => {
    if (!fromMain(event) || typeof base64 !== 'string' || !safeStorage.isEncryptionAvailable()) return '';
    try {
      return safeStorage.decryptString(Buffer.from(base64, 'base64'));
    } catch {
      return '';
    }
  });
}

async function chooseCaptureSource(sources: DesktopCapturerSource[]): Promise<CaptureChoice | null> {
  if (pendingCapture) finishCapture(null);

  return new Promise((resolve) => {
    const picker = new BrowserWindow({
      width: 886,
      height: 783,
      minWidth: 760,
      minHeight: 620,
      ...(mainWindow ? { parent: mainWindow } : {}),
      modal: Boolean(mainWindow),
      show: false,
      frame: false,
      title: 'Compartilhar tela — NexPlay',
      backgroundColor: '#090f1f',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'picker-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        devTools: false,
      },
    });

    pendingCapture = { window: picker, sources, resolve };
    picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    picker.webContents.on('will-navigate', (event) => event.preventDefault());
    picker.once('ready-to-show', () => picker.show());
    picker.once('closed', () => {
      if (pendingCapture?.window === picker) {
        const capture = pendingCapture;
        pendingCapture = null;
        capture.resolve(null);
      }
    });
    void picker.loadFile(path.join(__dirname, '../src/picker.html'));
  });
}

function installSessionSecurity(appUrl: URL): void {
  const appOrigin = appUrl.origin;
  // O túnel gratuito mostra um aviso intermediário que não é a interface do
  // NexPlay. Identificamos o cliente somente nas requisições ao próprio app,
  // mantendo a política de segurança e as demais origens intactas.
  if (appUrl.hostname.endsWith('.ngrok-free.dev')) {
    session.defaultSession.webRequest.onBeforeSendHeaders(
      { urls: [appOrigin + '/*'] },
      (details, callback) => callback({
        requestHeaders: {
          ...details.requestHeaders,
          'ngrok-skip-browser-warning': 'nexplay-desktop',
        },
      }),
    );
  }
  const websocketOrigin = `${appUrl.protocol === 'https:' ? 'wss:' : 'ws:'}//${appUrl.host}`;
  const developmentConnections = app.isPackaged
    ? ''
    : ' https: wss: http://localhost:* ws://localhost:*';
  // 'wasm-unsafe-eval' só libera compilar/instanciar WebAssembly (o filtro de
  // ruído por IA rodam como módulos WASM) — não abre eval de JS arbitrário
  // como 'unsafe-eval' faria; sem isso o Chromium bloqueia silenciosamente
  // qualquer WebAssembly.instantiate quando há CSP restringindo script-src.
  const scriptSource = app.isPackaged
    ? "script-src 'self' 'wasm-unsafe-eval'"
    : "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'";
  const styleSource = app.isPackaged ? "style-src 'self'" : "style-src 'self' 'unsafe-inline'";
  // A cor de destaque personalizada (hex livre) na tela de Aparência precisa mutar
  // a custom property --accent via element.style em runtime. style-src sozinho
  // bloquearia isso no build empacotado; liberamos só o atributo style="" (não
  // <style>/style-src geral) para essa única finalidade.
  const styleAttrSource = "style-src-attr 'unsafe-inline'";
  const contentSecurityPolicy = [
    "default-src 'self'",
    scriptSource,
    styleSource,
    styleAttrSource,
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob: mediastream:",
    // data: aqui é defesa em profundidade — o soundboard decodifica a
    // data: URL manualmente (sem fetch) exatamente pra não depender disso,
    // mas connect-src é quem rege fetch()/XHR (media-src/img-src não
    // cobrem isso), então liberar o esquema evita a mesma classe de bug
    // "Failed to fetch" em qualquer outro fetch(dataUrl) que apareça depois.
    `connect-src 'self' data: ${appOrigin} ${websocketOrigin}${developmentConnections}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (!isAllowedAppUrl(details.url, appOrigin)) {
      callback(details.responseHeaders ? { responseHeaders: details.responseHeaders } : {});
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [contentSecurityPolicy],
      },
    });
  });

  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      const allowedPermission = isAllowedPermission(permission);
      const allowedOrigin = isAllowedPermissionOrigin(
        appOrigin,
        requestingOrigin,
        details.securityOrigin,
        details.requestingUrl,
        webContents?.getURL(),
      );
      // O Chromium 152 faz uma pré-checagem de câmera/microfone enquanto a
      // BrowserWindow ainda está navegando. Nessa chamada todos os campos de
      // origem chegam vazios; negar aqui fica em cache e bloqueia o pedido real
      // que vem logo depois. A pré-checagem pode passar porque a autorização
      // efetiva continua sendo validada por origem no RequestHandler abaixo.
      const originlessMediaPreflight =
        permission === 'media' &&
        !requestingOrigin &&
        !details.securityOrigin &&
        !details.requestingUrl &&
        !webContents?.getURL();
      const granted = allowedPermission && (allowedOrigin || originlessMediaPreflight);
      debugLog(
        `permission-check permission=${permission} mediaType=${details.mediaType || '-'} requestingOrigin=${requestingOrigin || '-'} securityOrigin=${details.securityOrigin || '-'} requestingUrl=${details.requestingUrl || '-'} webContentsUrl=${webContents?.getURL() || '-'} preflight=${originlessMediaPreflight} originAllowed=${allowedOrigin} granted=${granted}`,
      );
      return granted;
    },
  );

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      const securityOrigin = 'securityOrigin' in details ? details.securityOrigin : undefined;
      const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined;
      const allowedPermission = isAllowedPermission(permission);
      const allowedOrigin = isAllowedPermissionOrigin(
        appOrigin,
        details.requestingUrl,
        securityOrigin,
        webContents.getURL(),
      );
      const granted = allowedPermission && allowedOrigin;
      const cameraStatus = mediaTypes?.includes('video')
        ? systemPreferences.getMediaAccessStatus('camera')
        : 'not-requested';
      const microphoneStatus = mediaTypes?.includes('audio')
        ? systemPreferences.getMediaAccessStatus('microphone')
        : 'not-requested';
      debugLog(
        `permission-request permission=${permission} mediaTypes=${mediaTypes?.join(',') || '-'} originAllowed=${allowedOrigin} camera=${cameraStatus} microphone=${microphoneStatus} granted=${granted}`,
      );
      callback(granted);
    },
  );

  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    // O seletor proprio e aberto antes do getDisplayMedia. Enquanto o usuario
    // escolhe a fonte, a ativacao transitoria do clique expira no Chromium;
    // nesse fluxo, a fonte pre-armada e a autorizacao explicita e recente.
    const hasFreshPreArmedCapture =
      preArmedCapture !== null && Date.now() - preArmedCapture.armedAt < PRE_ARM_TTL_MS;
    if (
      (!request.userGesture && !hasFreshPreArmedCapture) ||
      !request.videoRequested ||
      !isAllowedAppUrl(request.securityOrigin, appOrigin)
    ) {
      callback({});
      return;
    }

    let callbackUsed = false;
    try {
      let choice: CaptureChoice | null;
      if (hasFreshPreArmedCapture && preArmedCapture) {
        choice = preArmedCapture;
        preArmedCapture = null;
      } else {
        preArmedCapture = null;
        const sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: { width: 320, height: 180 },
          fetchWindowIcons: false,
        });
        choice = await chooseCaptureSource(sources);
      }
      if (!choice) {
        callbackUsed = true;
        callback({});
        return;
      }

      callbackUsed = true;
      if (request.audioRequested && choice.shareAudio && process.platform === 'win32') {
        callback({ video: choice.source, audio: 'loopback' });
      } else {
        callback({ video: choice.source });
      }
    } catch (error) {
      console.error('Falha ao selecionar fonte de captura:', error);
      if (!callbackUsed) callback({});
    }
  });
}

// ---- Preferências do app ----
function desktopSettingsPath(): string {
  return path.join(app.getPath('userData'), 'desktop-settings.json');
}

function loadDesktopSettings(): DesktopSettings {
  try {
    return parseDesktopSettings(readFileSync(desktopSettingsPath(), 'utf8'));
  } catch {
    return { ...DEFAULT_DESKTOP_SETTINGS };
  }
}

// "Iniciar com o Windows" só existe no app instalado (a versão portátil roda de uma pasta temporária, que muda a cada abertura).
function canLaunchAtLogin(): boolean {
  return process.platform === 'win32' && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE;
}

function applyLaunchAtLogin(): void {
  if (!canLaunchAtLogin()) return;
  try {
    app.setLoginItemSettings({ openAtLogin: desktopSettings.launchAtLogin, args: desktopSettings.launchAtLogin ? [HIDDEN_LAUNCH_ARGUMENT] : [] });
  } catch (error) {
    debugLog(`iniciar com o Windows falhou: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---- Atalhos globais (mutar/ensurdecer mesmo com o NexPlay em segundo plano) ----
// globalShortcut.register nunca lança por causa de outro app já ter registrado a mesma
// combinação — só falha silenciosamente (só lança se o formato do Accelerator for inválido).
// Por isso confere com isRegistered() depois de cada tentativa, pra currentSettingsView() poder
// avisar a pessoa que um atalho configurado não está realmente ativo.
function registerGlobalHotkeys(): void {
  globalShortcut.unregisterAll();
  for (const [accelerator, channel] of [
    [desktopSettings.globalMuteHotkey, 'global-hotkey:mute-toggle'],
    [desktopSettings.globalDeafenHotkey, 'global-hotkey:deafen-toggle'],
  ] as const) {
    if (!accelerator) continue;
    try {
      globalShortcut.register(accelerator, () => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send(channel);
        }
      });
      if (!globalShortcut.isRegistered(accelerator)) {
        debugLog(`atalho global "${accelerator}" não registrou: já está em uso por outro programa.`);
      }
    } catch (error) {
      debugLog(`atalho global "${accelerator}" é inválido: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function currentSettingsView() {
  return {
    ...desktopSettings,
    // A verdade sobre "iniciar com o Windows" é o Windows (a pessoa também pode mudar em Configurações > Aplicativos > Inicialização).
    launchAtLogin: canLaunchAtLogin() ? app.getLoginItemSettings().openAtLogin : false,
    launchAtLoginAvailable: canLaunchAtLogin(),
    trayAvailable: tray !== null,
    // false quando configurado mas não registrou de verdade (outro programa já usa a combinação).
    globalMuteHotkeyActive: desktopSettings.globalMuteHotkey ? globalShortcut.isRegistered(desktopSettings.globalMuteHotkey) : true,
    globalDeafenHotkeyActive: desktopSettings.globalDeafenHotkey ? globalShortcut.isRegistered(desktopSettings.globalDeafenHotkey) : true,
  };
}

function installSettingsIpc(): void {
  ipcMain.handle('desktop:get-settings', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    return currentSettingsView();
  });
  ipcMain.handle('desktop:set-settings', (event, input: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const patch = sanitizeSettingsPatch(input);
    if (!patch) return currentSettingsView();
    desktopSettings = { ...desktopSettings, ...patch };
    try {
      writeFileSync(desktopSettingsPath(), JSON.stringify(desktopSettings, null, 2), 'utf8');
    } catch (error) {
      debugLog(`não gravou as preferências: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (patch.launchAtLogin !== undefined) applyLaunchAtLogin();
    if (patch.globalMuteHotkey !== undefined || patch.globalDeafenHotkey !== undefined) registerGlobalHotkeys();
    debugLog(`preferências: ${JSON.stringify(desktopSettings)}`);
    return currentSettingsView();
  });
}

// ---- Bandeja do sistema ----
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  hiddenToTray = false;
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

// No app instalado o ícone é copiado para a pasta de recursos (extraResources); no desenvolvimento vem da pasta build.
function trayIconPath(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'tray.ico') : path.join(__dirname, '../build/icon.ico');
}

function createTray(): void {
  if (tray) return;
  try {
    const icon = nativeImage.createFromPath(trayIconPath());
    if (icon.isEmpty()) {
      debugLog(`bandeja: ícone não encontrado em ${trayIconPath()}; o X vai fechar o app`);
      return;
    }
    const created = new Tray(icon);
    created.setToolTip('NexPlay');
    created.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Abrir NexPlay', click: showMainWindow },
        { type: 'separator' },
        { label: 'Sair do NexPlay', click: () => app.quit() },
      ]),
    );
    created.on('click', showMainWindow);
    tray = created;
    debugLog('bandeja criada');
  } catch (error) {
    debugLog(`bandeja falhou: ${error instanceof Error ? error.message : String(error)}; o X vai fechar o app`);
    tray = null;
  }
}

// Na primeira vez que o X esconde o app avisa que ele continua rodando (como o Discord), para ninguém achar que
// travou ou ficar sem saber como sair de vez. O aviso aparece uma única vez por instalação.
function hintRunningInBackground(): void {
  if (process.platform !== 'win32' || !tray) return;
  try {
    const flag = path.join(app.getPath('userData'), 'background-hint-shown');
    if (existsSync(flag)) return;
    writeFileSync(flag, new Date().toISOString(), 'utf8');
    tray.displayBalloon({
      iconType: 'info',
      title: 'O NexPlay continua rodando',
      content: 'Clique no ícone da bandeja para abrir de novo. Para sair de vez, use "Sair do NexPlay" no menu dele.',
    });
  } catch (error) {
    debugLog(`aviso da bandeja falhou: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---- Tela de abertura ----
// Aparece assim que o app começa, com a logo animada e o passo atual, e some quando a janela
// principal está pronta. Fica no mínimo SPLASH_MIN_MS na tela para a animação ser vista mesmo
// quando o servidor responde rápido.
const SPLASH_MIN_MS = 1_800;
let splash: BrowserWindow | null = null;
let splashShownAt = 0;
let splashStatus = 'Iniciando';

function applySplashStatus(): void {
  if (!splash || splash.isDestroyed()) return;
  splash.webContents
    .executeJavaScript(`window.__setStatus && window.__setStatus(${JSON.stringify(splashStatus)})`)
    .catch(() => {});
}

function setSplashStatus(text: string): void {
  splashStatus = text;
  applySplashStatus();
}

function showSplash(): void {
  try {
    const window = new BrowserWindow({
      width: 380,
      height: 460,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      title: 'NexPlay',
      backgroundColor: '#070c1a',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
    });
    splash = window;
    window.setMenuBarVisibility(false);
    window.once('ready-to-show', () => {
      splashShownAt = Date.now();
      window.show();
    });
    window.webContents.on('did-finish-load', applySplashStatus);
    window.on('closed', () => {
      if (splash === window) splash = null;
    });
    void window.loadFile(path.join(__dirname, '../src/splash.html'), { query: { v: app.getVersion() } });
  } catch (error) {
    // A tela de abertura é só apresentação: se falhar, o app abre do mesmo jeito.
    debugLog(`splash falhou: ${error instanceof Error ? error.message : String(error)}`);
    splash = null;
  }
}

function splashRemainingMs(): number {
  if (!splash || splash.isDestroyed() || splashShownAt === 0) return 0;
  return Math.max(0, SPLASH_MIN_MS - (Date.now() - splashShownAt));
}

function closeSplash(immediately = false): void {
  const target = splash;
  if (!target || target.isDestroyed()) return;
  splash = null;
  const close = () => {
    if (!target.isDestroyed()) target.close();
  };
  if (immediately) {
    close();
    return;
  }
  target.webContents.executeJavaScript("document.body.classList.add('leaving')").catch(() => {});
  setTimeout(close, 260);
}

// Link nexplay://convite/<CÓDIGO> que abriu o app (ou chegou de uma segunda instância). Só é
// entregue à página quando ela terminou de carregar; até lá fica guardado.
let pendingDeepLink: string | null = findDeepLink(process.argv);
let rendererReady = false;

function deliverDeepLink(link: string): void {
  if (mainWindow && rendererReady) {
    mainWindow.webContents.send('deep-link', link);
    return;
  }
  pendingDeepLink = link;
}

// Servidor fora do ar: a janela mostra a tela guardada no próprio app (a mesma do site, copiada no build) e fica
// perguntando ao servidor até ele responder. Servidor que some sem recusar a conexão faz o Chromium esperar muito antes
// de desistir, por isso o limite de carregamento.
const SERVER_LOAD_TIMEOUT_MS = 15_000;
const SERVER_CHECK_EVERY_MS = 5_000;
const SERVER_PROBE_TIMEOUT_MS = 3_000;
let showingOfflineScreen = false;
let serverCheckTimer: NodeJS.Timeout | null = null;
let serverLoadTimer: NodeJS.Timeout | null = null;
let serverLoadGeneration = 0;

function clearServerLoadTimer(): void {
  if (serverLoadTimer) clearTimeout(serverLoadTimer);
  serverLoadTimer = null;
}

async function isAppServerReady(appUrl: URL): Promise<boolean> {
  try {
    const response = await net.fetch(new URL('/api/health', appUrl).toString(), {
      cache: 'no-store',
      headers: appUrl.hostname.endsWith('.ngrok-free.dev')
        ? { 'ngrok-skip-browser-warning': 'nexplay-desktop' }
        : {},
      signal: AbortSignal.timeout(SERVER_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null && 'status' in body && body.status === 'ok';
  } catch {
    return false;
  }
}

function loadApp(window: BrowserWindow, appUrl: URL): void {
  clearServerLoadTimer();
  const generation = ++serverLoadGeneration;
  void (async () => {
    const ready = await isAppServerReady(appUrl);
    if (window.isDestroyed() || generation !== serverLoadGeneration) return;
    if (!ready) {
      debugLog('servidor ainda não está pronto; aguardando recuperação');
      showOfflineScreen(window, appUrl);
      return;
    }
    serverLoadTimer = setTimeout(() => {
      debugLog('servidor não respondeu a tempo');
      if (!window.isDestroyed()) showOfflineScreen(window, appUrl);
    }, SERVER_LOAD_TIMEOUT_MS);
    try {
      await window.loadURL(appUrl.toString());
    } catch {
      if (!window.isDestroyed() && generation === serverLoadGeneration) showOfflineScreen(window, appUrl);
    }
  })();
}

function showOfflineScreen(window: BrowserWindow, appUrl: URL): void {
  clearServerLoadTimer();
  ++serverLoadGeneration;
  if (showingOfflineScreen || window.isDestroyed()) return;
  showingOfflineScreen = true;
  void window.loadFile(path.join(__dirname, 'suspensao/suspensao.html'));
  serverCheckTimer = setInterval(() => {
    void isAppServerReady(appUrl).then((ready) => {
      if (!ready || window.isDestroyed() || !showingOfflineScreen) return;
      debugLog('servidor voltou');
      if (serverCheckTimer) clearInterval(serverCheckTimer);
      serverCheckTimer = null;
      showingOfflineScreen = false;
      loadApp(window, appUrl);
    });
  }, SERVER_CHECK_EVERY_MS);
}

// Estado da janela (tamanho/posição/maximizado), para reabrir como foi deixado.
const windowStateFile = (): string => path.join(app.getPath('userData'), 'window-state.json');

function readWindowState(): WindowState {
  try {
    return parseWindowState(readFileSync(windowStateFile(), 'utf8'));
  } catch {
    return { ...DEFAULT_WINDOW_STATE };
  }
}

let saveWindowStateTimer: NodeJS.Timeout | null = null;
function saveWindowState(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  // getNormalBounds dá o retângulo de restaurar mesmo com a janela maximizada.
  const b = win.getNormalBounds();
  const state: WindowState = { width: b.width, height: b.height, x: b.x, y: b.y, maximized: win.isMaximized() };
  try {
    writeFileSync(windowStateFile(), serializeWindowState(state), 'utf8');
  } catch (error) {
    debugLog(`salvar estado da janela falhou: ${String(error)}`);
  }
}
function scheduleSaveWindowState(win: BrowserWindow): void {
  if (saveWindowStateTimer) clearTimeout(saveWindowStateTimer);
  saveWindowStateTimer = setTimeout(() => saveWindowState(win), 400);
}

function createMainWindow(appUrl: URL): BrowserWindow {
  const saved = readWindowState();
  // Posição salva num monitor que sumiu abriria a janela fora da tela: só usa
  // o canto guardado se ainda estiver visível em algum monitor atual.
  const useSavedPosition =
    saved.x !== undefined &&
    saved.y !== undefined &&
    isPositionVisible(
      { x: saved.x, y: saved.y, width: saved.width, height: saved.height },
      screen.getAllDisplays().map((d) => d.workArea),
    );

  const window = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(useSavedPosition ? { x: saved.x, y: saved.y } : {}),
    minWidth: 1280,
    minHeight: 720,
    show: false,
    frame: false,
    title: 'NexPlay',
    backgroundColor: '#050917',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      devTools: !app.isPackaged,
      // Escondido na bandeja o app precisa continuar ao vivo (call, conexão em tempo real, mensagens): sem isso o
      // Chromium desacelera os timers da janela escondida e a conexão pode cair.
      backgroundThrottling: false,
    },
  });

  if (saved.maximized) window.maximize();
  // Salva o estado da janela quando a pessoa a move, redimensiona ou (des)maximiza,
  // e uma última vez ao fechar — para reabrir exatamente como ficou.
  const onWindowStateChange = () => scheduleSaveWindowState(window);
  const onMaximizeChange = () => {
    scheduleSaveWindowState(window);
    // Avisa o renderer para o ícone trocar entre Maximizar e Restaurar.
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(CH.window.maximizedChanged, window.isMaximized());
    }
  };
  window.on('resize', onWindowStateChange);
  window.on('move', onWindowStateChange);
  window.on('maximize', onMaximizeChange);
  window.on('unmaximize', onMaximizeChange);
  window.on('close', () => saveWindowState(window));

  // Links de mensagem são <a target="_blank">. Antes este tratador negava tudo e
  // nada abria o link no app desktop. Agora só http(s) vai pro navegador do
  // sistema; a janela em si continua negada, e qualquer outro esquema é ignorado.
  window.webContents.setWindowOpenHandler(({ url }) => {
    const external = externalWebUrl(url);
    if (external) {
      shell.openExternal(external).catch((error: unknown) => debugLog(`openExternal falhou: ${String(error)}`));
    } else {
      debugLog(`window.open bloqueado: ${url.slice(0, 120)}`);
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppUrl(targetUrl, appUrl.origin)) event.preventDefault();
  });
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const isReloadCombo = (input.control || input.meta) && input.key.toLowerCase() === 'r' && !input.alt && !input.shift;
    if (isReloadCombo || input.key === 'F5') {
      event.preventDefault();
      window.webContents.reloadIgnoringCache();
    } else if (input.key === 'F11') {
      event.preventDefault();
      window.setFullScreen(!window.isFullScreen());
    } else if (input.key === 'Escape' && window.isFullScreen()) {
      event.preventDefault();
      window.setFullScreen(false);
    }
  });
  const emitFullscreenState = () => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    const fullscreen = window.isFullScreen();
    debugLog(`native fullscreen changed enabled=${fullscreen}`);
    window.webContents.send('window:fullscreen-changed', fullscreen);
  };
  window.on('enter-full-screen', emitFullscreenState);
  window.on('leave-full-screen', emitFullscreenState);
  window.once('ready-to-show', () => {
    if (shouldStartHidden(process.argv, desktopSettings, tray !== null)) {
      debugLog('ready-to-show fired; aberto pelo Windows, fica na bandeja');
      return;
    }
    debugLog('ready-to-show fired, calling show()');
    setSplashStatus('Abrindo');
    // Se a página carregou antes da animação cumprir o tempo mínimo, espera o que falta.
    setTimeout(() => {
      if (!window.isDestroyed() && !hiddenToTray) window.show();
    }, splashRemainingMs());
  });
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
    debugLog(`did-fail-load errorCode=${errorCode} description=${errorDescription} isMainFrame=${isMainFrame}`);
    if (errorCode === -3 || !isMainFrame) return;
    // Aberto sozinho pelo Windows a rede pode ainda não ter subido: a tela fica pronta, escondida, e o app entra sozinho
    // quando o servidor responder.
    showOfflineScreen(window, appUrl);
  });
  window.webContents.on('did-navigate', (_event, url, httpResponseCode) => {
    if (isAllowedAppUrl(url, appUrl.origin) && httpResponseCode >= 400) {
      debugLog(`página do servidor retornou HTTP ${httpResponseCode}; aguardando recuperação`);
      showOfflineScreen(window, appUrl);
    }
  });
  window.webContents.on('did-start-loading', () => {
    rendererReady = false;
  });
  window.webContents.on('did-finish-load', () => {
    debugLog('did-finish-load');
    clearServerLoadTimer();
    if (showingOfflineScreen) return;
    rendererReady = true;
    if (pendingDeepLink) {
      window.webContents.send('deep-link', pendingDeepLink);
      pendingDeepLink = null;
    }
  });
  window.webContents.on('dom-ready', () => debugLog('dom-ready'));
  // DevTools fica desligado no build empacotado, então sem isso nenhum
  // console.error/warn/log da página (nem exceções não tratadas do React)
  // chegam a algum lugar que dê pra ler depois.
  window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    const levelName = ['verbose', 'info', 'warning', 'error'][level] ?? String(level);
    debugLog(`renderer console [${levelName}] ${message} (${sourceId}:${line})`);
  });
  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    debugLog(`preload-error path=${preloadPath} error=${error.stack || error.message}`);
  });
  window.webContents.on('render-process-gone', (_event, details) => debugLog(`render-process-gone: ${JSON.stringify(details)}`));
  window.webContents.on('unresponsive', () => debugLog('webContents unresponsive'));
  window.webContents.on('responsive', () => debugLog('webContents responsive again'));
  window.on('show', () => {
    debugLog('window show event');
    closeSplash();
  });
  window.on('close', (event) => {
    debugLog(`window close event (quitting=${isQuitting}, tray=${Boolean(tray)}, closeToTray=${desktopSettings.closeToTray})`);
    if (!shouldHideOnClose(desktopSettings, tray !== null, isQuitting)) return;
    // O X (ou Alt+F4) só esconde a janela; o app segue rodando na bandeja.
    event.preventDefault();
    hiddenToTray = true;
    window.hide();
    hintRunningInBackground();
  });
  // Desligar ou sair da sessão do Windows não pode ser barrado pelo "esconder na bandeja".
  window.on('session-end', () => {
    isQuitting = true;
  });
  window.on('closed', () => {
    clearServerLoadTimer();
    ++serverLoadGeneration;
    if (serverCheckTimer) clearInterval(serverCheckTimer);
    serverCheckTimer = null;
    showingOfflineScreen = false;
    debugLog('window closed event');
  });
  // ready-to-show normalmente dispara no primeiro paint; se por algum motivo
  // não disparar (perda do evento, hang de carregamento sem did-fail-load),
  // isso garante que a janela apareça de qualquer forma em vez de ficar
  // rodando invisível pra sempre.
  const forceShowTimer = setTimeout(() => {
    if (!window.isDestroyed() && !window.isVisible() && !shouldStartHidden(process.argv, desktopSettings, tray !== null)) {
      debugLog('forcing show() after timeout — ready-to-show never fired');
      window.show();
    }
  }, 8_000);
  window.once('show', () => clearTimeout(forceShowTimer));
  window.once('closed', () => clearTimeout(forceShowTimer));
  window.once('closed', clearServerLoadTimer);
  loadApp(window, appUrl);
  return window;
}

if (hasSingleInstanceLock) {
  app.on('second-instance', (_event, argv) => {
    // Clicar num link nexplay://convite/... com o app já aberto abre uma segunda instância, que
    // entrega o link a esta e fecha.
    const link = findDeepLink(argv);
    if (link) deliverDeepLink(link);
    // Com o app escondido na bandeja, abrir o atalho de novo traz a janela de volta.
    showMainWindow();
  });
  app.whenReady().then(async () => {
    debugLog('whenReady resolved');
    desktopSettings = loadDesktopSettings();
    // Aberto sozinho pelo Windows e para ficar na bandeja: sem tela de abertura.
    const hiddenLaunch = process.argv.includes(HIDDEN_LAUNCH_ARGUMENT) && desktopSettings.startMinimized;
    if (!hiddenLaunch) showSplash();
    try {
      const appUrl = readConfiguredUrl();
      debugLog(`appUrl=${appUrl.toString()} isPackaged=${app.isPackaged}`);
      if (app.isPackaged && appUrl.protocol !== 'https:') {
        throw new Error('O cliente de produção exige uma URL HTTPS.');
      }
      // Faz o Windows abrir o NexPlay ao clicar em nexplay://... (o instalador também registra o protocolo).
      if (app.isPackaged) app.setAsDefaultProtocolClient('nexplay');
      Menu.setApplicationMenu(null);
      installPickerIpc();
      installSettingsIpc();
      applyLaunchAtLogin();
      debugLog('installPickerIpc done');
      installSessionSecurity(appUrl);
      debugLog('installSessionSecurity done');
      setSplashStatus('Conectando ao servidor');
      mainWindow = createMainWindow(appUrl);
      debugLog('createMainWindow done');
      mainWindow.once('closed', () => {
        mainWindow = null;
      });
      registerGlobalHotkeys();
      createTray();
      const { startActivityMonitor } = await import('./activity.js');
      stopActivityMonitor = startActivityMonitor((activity) => {
        currentActivity = activity;
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('activity:changed', activity);
        }
      }, debugLog);
      debugLog('startActivityMonitor done');
      initAutoUpdater();
      debugLog('initAutoUpdater done');
    } catch (error) {
      debugLog(`whenReady handler threw: ${error instanceof Error ? error.stack || error.message : String(error)}`);
      // Sem janela principal a tela de abertura ficaria aberta para sempre: avisa e encerra.
      closeSplash(true);
      dialog.showErrorBox('NexPlay não conseguiu iniciar', error instanceof Error ? error.message : String(error));
      app.quit();
    }
  }).catch((error) => {
    debugLog(`whenReady promise rejected: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  });
}

app.on('window-all-closed', () => {
  debugLog('window-all-closed -> quit');
  app.quit();
});
app.on('before-quit', () => {
  debugLog('before-quit');
  isQuitting = true;
  // Tira o ícone da bandeja já, senão ele fica "fantasma" até o mouse passar por cima.
  tray?.destroy();
  tray = null;
  stopActivityMonitor?.();
  stopActivityMonitor = null;
});
app.on('will-quit', () => {
  debugLog('will-quit');
  globalShortcut.unregisterAll();
});
app.on('quit', (_event, exitCode) => debugLog(`quit exitCode=${exitCode}`));
app.on('child-process-gone', (_event, details) => debugLog(`child-process-gone: ${JSON.stringify(details)}`));

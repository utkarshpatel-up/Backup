'use strict';
const { app, BrowserWindow, Menu, ipcMain, dialog, shell, nativeTheme, nativeImage, safeStorage, net, globalShortcut, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { PythonBridge } = require('./python-bridge');
const { openFolderGroups } = require('./open-folders');
const { ScheduleOcr } = require('./schedule-ocr');
const { trustedHandle, restrictNavigation } = require('./ipc-security');
const { FlushHandshake, CloseCoordinator } = require('./close-coordinator');
const { createSyncHost } = require('./sync/host');
const { registerSyncIpc } = require('./sync/ipc');
const { writeAtomic } = require('./sync/vault');
const { createUpdater } = require('./updater');
const { teamServerStatus } = require('./team-server');
const eject = require('./eject');
const folderLock = require('./folder-lock');
app.setName('AV Backup');
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();

let win = null;
let bridge = null;
let scheduleOcr = null;   // started on the first schedule picture
let syncHost = null;
let updater = null;
let closer = null;
let quittingApproved = false;
let quitPending = null;
let teamProbe = null;   // one probe at a time; overlapping callers share it
const APP_FILE = path.join(__dirname, '..', 'renderer', 'index.html');
const APP_URL = pathToFileURL(APP_FILE).href;
const handle = trustedHandle(ipcMain, () => win, APP_URL);
const flush = new FlushHandshake({ ipcMain, getWindow: () => win, appUrl: APP_URL });

const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')); } catch { return {}; }
}
function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  writeAtomic(fs, SETTINGS_FILE(), JSON.stringify(next, null, 2));
  return next;
}

/** Earlier versions could hold a Frappe URL, API key and secret here. Never keep them. */
function forgetFrappeConnection() {
  const settings = loadSettings();
  const cache = path.join(app.getPath('userData'), 'frappe-report.xlsx');
  const wasCache = settings.reportSource === cache;
  if ('frappe' in settings || 'reportFetchedAt' in settings || wasCache) {
    delete settings.frappe;
    delete settings.reportFetchedAt;
    if (wasCache) delete settings.reportSource;
    writeAtomic(fs, SETTINGS_FILE(), JSON.stringify(settings, null, 2));
  }
  fs.rmSync(cache, { force: true });
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ------------------------------------------------------------------ theme
// The app ships dark by default. The choice is forced through nativeTheme so it
// wins over the OS setting, and the renderer's CSS (which already carries a full
// dark palette under prefers-color-scheme: dark) follows it live — no reload.
function currentTheme() {
  return loadSettings().theme === 'light' ? 'light' : 'dark';   // default dark
}
function applyTheme(theme) {
  nativeTheme.themeSource = theme === 'light' ? 'light' : 'dark';
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        {
          id: 'toggle-dark',
          label: 'Toggle dark mode',
          type: 'checkbox',
          checked: currentTheme() === 'dark',
          accelerator: isMac ? 'Cmd+Shift+D' : 'Ctrl+Shift+D',
          click: (item) => {
            const next = currentTheme() === 'dark' ? 'light' : 'dark';
            saveSettings({ theme: next });
            applyTheme(next);
            item.checked = next === 'dark';
          },
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Drive',
      submenu: [{
        // The shortcut itself is system-wide (registered below), so it is shown
        // in the label rather than set as this item's accelerator.
        label: `Eject card${ejectAccelerator ? `  (${ejectAccelerator.replace('Control', 'Ctrl').replace('Command', 'Cmd')})` : ''}`,
        click: () => ejectPressed(),
      }],
    },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ role: 'about' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --------------------------------------------------------------- eject card
// One system-wide shortcut while the app runs: it works from Explorer too.
let ejectAccelerator = '';
function registerEjectShortcut() {
  for (const acc of eject.ACCELERATORS) {
    try { if (globalShortcut.register(acc, ejectPressed)) { ejectAccelerator = acc; break; } } catch (_) { /* taken */ }
  }
  buildMenu();   // the menu shows the shortcut that was free
}
let ejectRunning = false;
async function ejectPressed() {
  if (ejectRunning || !win || win.isDestroyed()) return;
  ejectRunning = true;
  try {
    const target = await eject.frontExplorerTarget();
    // The page knows what is in use; it answers through eject:drives.
    send('eject:request', eject.pickDrives(target));
  } finally { ejectRunning = false; }
}
function ejectNotify(body) {
  try { if (Notification.isSupported()) new Notification({ title: 'AV Backup', body }).show(); } catch (_) { /* toast only */ }
}

function createWindow() {
  win = new BrowserWindow({
    title: 'AV Backup',
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon.png'),
    width: 1360,
    height: 900,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#12141a' : '#f6f7f9',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep working when the window is minimised or behind another app: Chromium
      // otherwise slows its timers to a crawl, and pdf.js stalls drawing a
      // schedule's pages until the window comes back.
      backgroundThrottling: false,
    },
  });
  const window = win;
  restrictNavigation(window.webContents, APP_URL);
  window.loadFile(APP_FILE);
  win.maximize();
  closer = new CloseCoordinator({
    isBusy: () => !!global.__vingestBusy,
    confirmStop: async () => (await dialog.showMessageBox(window, {
      type: 'warning', buttons: ['Keep running', 'Stop and quit'], defaultId: 0, cancelId: 0,
      message: 'A copy is still running.', detail: 'Quitting now leaves the session folder incomplete.',
    })).response === 1,
    flushRenderer: () => flush.request(window),
    flushLocal: () => syncHost && syncHost.flushLocal(),
    confirmDiscard: async () => (await dialog.showMessageBox(window, {
      type: 'warning', buttons: ['Keep app open', 'Quit without saving'], defaultId: 0, cancelId: 0,
      message: 'Pending changes could not be saved.',
      detail: 'Keep the app open and fix the save problem. Quitting without saving may lose your latest edits.',
    })).response === 1,
    cancelled: () => { if (!window.isDestroyed()) window.webContents.send('app:close-cancelled'); },
  });
  const controller = closer;
  window.on('close', (e) => {
    if (controller.approved) return;
    e.preventDefault();
    controller.request().then((ok) => { if (ok && !window.isDestroyed()) { global.__vingestBusy = false; window.close(); } });
  });
  window.on('closed', () => { flush.cancel(window); if (win === window) win = null; });
}

function createBridge() {
  // A previous worker can finish shutting down after its replacement is ready.
  const current = new PythonBridge({
    onProgress: (msg) => { if (bridge === current) send('py:progress', msg); },
    onStatus: (msg) => { if (bridge === current) send('py:status', msg); },
  });
  bridge = current;
  return bridge;
}

app.whenReady().then(() => {
  if (!primaryInstance) return;
  forgetFrappeConnection();
  applyTheme(currentTheme());   // force dark (default) before the window paints
  buildMenu();
  createBridge();
  syncHost = createSyncHost({ dir: app.getPath('userData'), safeStorage });
  registerSyncIpc({ ipcMain, getWindow: () => win, appUrl: APP_URL, getHost: () => syncHost, isClosing: () => !!(closer && closer.pending) });
  updater = createUpdater({
    app, shell, net, send: (s) => send('update:status', s),
    approveQuit: async () => {
      if (!closer || !await closer.request()) return false;
      quittingApproved = true; global.__vingestBusy = false;
      return true;
    },
  });
  createWindow();
  registerEjectShortcut();
  // Look once shortly after start; a failed check only shows in the sidebar.
  if (app.isPackaged) setTimeout(() => updater.check(), 10000);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (!bridge) createBridge();
      createWindow();
    }
  });
});

app.on('second-instance', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('before-quit', (event) => {
  if (quittingApproved || !win || win.isDestroyed()) return;
  event.preventDefault();
  if (!quitPending) quitPending = closer.request().then((ok) => {
    if (ok) { quittingApproved = true; global.__vingestBusy = false; app.quit(); }
  }).finally(() => { quitPending = null; });
});

app.on('will-quit', () => globalShortcut.unregisterAll());

app.on('window-all-closed', () => {
  // macOS keeps the app running after the last window closes. Never hand
  // a reopened window the worker whose stdin we just closed.
  if (bridge) { bridge.stop(); bridge = null; }
  if (scheduleOcr) scheduleOcr.close();
  if (process.platform !== 'darwin') app.quit();
});

// ------------------------------------------------------------------ IPC

handle('py:call', async (_e, { method, params, id }) => {
  if (closer && closer.pending && method === 'execute_plan') return { ok: false, error: 'The app is preparing to close.' };
  try {
    if (['execute_plan', 'pending_backups', 'forget_backup'].includes(method)) {
      params = { ...params, journal_dir: path.join(app.getPath('userData'), 'backup-journals') };
    }
    const result = await bridge.call(method, params, id);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err.message, traceback: err.traceback };
  }
});

handle('py:reserveId', () => bridge.reserveId());
handle('py:cancel', (_e, targetId) => { bridge.cancel(targetId); return true; });
handle('py:restart', async () => {
  if (bridge?.pending.size) return { ok: false, error: 'Wait for the current engine operation to finish before restarting.' };
  if (bridge) bridge.stop();
  createBridge();
  try { return { ok: true, result: await bridge.start() }; }
  catch (err) { return { ok: false, error: err.message }; }
});

handle('update:status', () => updater.status());
handle('update:check', () => updater.check());
handle('update:download', () => updater.download());
handle('update:restart', () => updater.restart());
handle('update:openPage', () => updater.openPage());

// No arguments: the address comes from the saved sync config, never from the page.
handle('teamServer:status', (_e, ...args) => {
  if (args.length) throw new Error('Invalid arguments.');
  if (!teamProbe) {
    const engine = syncHost && syncHost.engine;
    teamProbe = teamServerStatus({ config: engine ? engine.publicConfig() : null, interfaces: os.networkInterfaces() })
      .finally(() => { teamProbe = null; });
  }
  return teamProbe;
});

handle('app:setBusy', (_e, busy) => { global.__vingestBusy = !!busy; return true; });

handle('dialog:pickFolder', async (_e, title) => {
  const label = title || 'Choose a folder';
  const r = await dialog.showOpenDialog(win, {
    title: label,
    // macOS open panels do not show `title`; `message` is the text the Finder
    // panel actually displays, so set both to keep the prompt visible there —
    // e.g. which drive's session folder to pick under "Only camera clips".
    message: label,
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

handle('dialog:pickVideoFiles', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose footage',
    message: 'Choose footage',   // macOS shows `message`, not `title`
    // Media is the default, but audio recorders, images and text guideline
    // files are all selectable — pick "All files" for anything else.
    filters: [
      { name: 'Media (video & audio)', extensions: [
        'mov', 'mp4', 'mxf', 'm4v', 'avi', 'mts', 'm2ts', 'mkv', 'braw', 'r3d', 'crm',
        'wav', 'mp3', 'aac', 'm4a', 'flac', 'ogg', 'opus', 'wma', 'aif', 'aiff'] },
      { name: 'Video', extensions: ['mov', 'mp4', 'mxf', 'm4v', 'avi', 'mts',
                                    'm2ts', 'mkv', 'braw', 'r3d', 'crm'] },
      { name: 'Audio', extensions: ['wav', 'mp3', 'aac', 'm4a', 'flac', 'ogg',
                                    'opus', 'wma', 'aif', 'aiff'] },
      { name: 'All files', extensions: ['*'] },
    ],
    properties: ['openFile', 'multiSelections'],
  });
  return r.canceled ? [] : r.filePaths;
});

handle('dialog:pickZip', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a zip archive',
    message: 'Choose a zip archive',   // macOS shows `message`, not `title`
    defaultPath: app.getPath('downloads'),
    filters: [{ name: 'Zip archives', extensions: ['zip'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

handle('dialog:pickCsv', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose the duration list exported from Frappe (CSV or Excel)',
    message: 'Choose the duration list exported from Frappe (CSV or Excel)',
    defaultPath: app.getPath('downloads'),
    filters: [
      { name: 'Duration list (CSV or Excel)', extensions: ['csv', 'xlsx', 'xlsm'] },
      { name: 'CSV files', extensions: ['csv'] },
      { name: 'Excel files', extensions: ['xlsx', 'xlsm'] },
      { name: 'All files', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

handle('dialog:pickExecutable', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Locate ffprobe',
    message: 'Locate ffprobe',   // macOS shows `message`, not `title`
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

handle('dialog:confirm', async (_e, { message, detail, confirmLabel, cancelLabel, danger }) => {
  const r = await dialog.showMessageBox(win, {
    type: danger ? 'warning' : 'question',
    buttons: [confirmLabel || 'Continue', cancelLabel || 'Cancel'],
    defaultId: danger ? 1 : 0,
    cancelId: 1,
    message,
    detail,
  });
  return r.response === 0;
});

// The page's answer to an eject request: the drives to eject, and why others were not.
handle('eject:drives', async (_e, drives, notes) => {
  const list = (Array.isArray(drives) ? drives : []).filter((d) => typeof d === 'string').slice(0, 12);
  const results = [];
  for (const d of list) results.push(await eject.ejectDrive(d));
  const lines = [
    ...results.map((r) => (r.ejected ? `Safe to remove ${r.drive}` : `${r.drive} not ejected: ${r.error}`)),
    ...(Array.isArray(notes) ? notes.filter((n) => typeof n === 'string').slice(0, 4) : []),
  ];
  if (lines.length) ejectNotify(lines.join('\n'));
  return results;
});
handle('eject:shortcut', () => ejectAccelerator);
// A session folder that would not rename: who holds it, and letting it go (Windows).
handle('folder:holders', (_e, folder) => folderLock.holders(folder));
handle('folder:release', (_e, folder) => folderLock.release(folder));

handle('shell:reveal', (_e, p) => {
  fs.existsSync(p) ? shell.showItemInFolder(p) : shell.openPath(path.dirname(p));
  return true;
});
handle('shell:open', (_e, p) => shell.openPath(p));
// A fixed address, never one the renderer supplies.
handle('shell:openFrappe', () => shell.openExternal('http://av.dbf.ooo'));

// Open each existing folder as its own window (Finder on macOS, Explorer on Win).
handle('shell:openFolders', async (_e, paths) => {
  const opened = [];
  const missing = [];
  for (const p of paths || []) {
    if (p && fs.existsSync(p)) { await shell.openPath(p); opened.push(p); }
    else if (p) missing.push(p);
  }
  return { opened, missing };
});

// Open groups of folders as tabbed windows — one window per group (destinations
// in one, camera cards in another), the folders inside it as tabs.
handle('shell:openFolderGroups', (_e, groups, options) =>
  openFolderGroups(groups, shell, process.platform, options));

handle('settings:get', () => loadSettings());
handle('settings:set', (_e, patch) => saveSettings(patch));

// ------------------------------------------------------- event schedules

const SCHEDULE_IMAGES = ['png', 'jpg', 'jpeg'];

handle('dialog:pickSchedule', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose the event schedule (one file, or several pictures and PDFs)',
    message: 'Choose the event schedule (one file, or several pictures and PDFs)',   // macOS shows `message`, not `title`
    defaultPath: app.getPath('downloads'),
    filters: [
      { name: 'Schedule (picture, PDF, Word, Excel, CSV)',
        extensions: [...SCHEDULE_IMAGES, 'pdf', 'docx', 'xlsx', 'xlsm', 'csv'] },
      { name: 'All files', extensions: ['*'] },
    ],
    // Several pictures or PDFs (a poster sent as two photos) read as one schedule.
    properties: ['openFile', 'multiSelections'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths;
});

handle('dialog:saveXlsx', async (_e, defaultName, title) => {
  const label = title || "Save the event's sheet";
  const r = await dialog.showSaveDialog(win, {
    title: label,
    message: label,
    defaultPath: path.join(app.getPath('downloads'), defaultName || 'Event_Schedule.xlsx'),
    filters: [{ name: 'Excel workbook', extensions: ['xlsx'] }],
  });
  return r.canceled ? null : r.filePath;
});

/** Read one schedule picture (a file path, or a PDF page rendered by the renderer). */
async function readSchedulePicture(image) {
  if (image.isEmpty()) {
    throw new Error('That picture could not be opened. Save it as a JPG or PNG and try again.');
  }
  const { width, height } = image.getSize();
  if (!scheduleOcr) scheduleOcr = new ScheduleOcr(app.getPath('userData'));
  return scheduleOcr.read(image.toPNG(), { width, height, data: image.toBitmap(), order: 'bgra' });
}

handle('schedule:ocrFile', async (_e, file) => {
  const image = nativeImage.createFromPath(file);
  const result = await readSchedulePicture(image);
  const preview = image.getSize().width > 1800 ? image.resize({ width: 1800 }) : image;
  return { ...result, preview: preview.toDataURL() };
});
handle('schedule:ocrImage', (_e, dataUrl) => readSchedulePicture(nativeImage.createFromDataURL(dataUrl)));
// The PDF's bytes for pdf.js in the renderer, which has no file access of its own.
handle('schedule:readPdf', (_e, file) => {
  if (!/\.pdf$/i.test(String(file))) throw new Error('Not a PDF.');
  return new Uint8Array(fs.readFileSync(file));
});

// Bigger app data kept beside settings.json: the event schedules (every
// assignment until the operator deletes it) and an imported city list.
const STORES = new Set(['schedules', 'cities']);
const storeFile = (name) => path.join(app.getPath('userData'), `${name}.json`);
handle('store:get', (_e, name) => {
  if (!STORES.has(name)) throw new Error(`Unknown store: ${name}`);
  try { return JSON.parse(fs.readFileSync(storeFile(name), 'utf8')); } catch { return null; }
});
handle('store:set', (_e, name, data) => {
  if (!STORES.has(name)) throw new Error(`Unknown store: ${name}`);
  const file = storeFile(name);
  writeAtomic(fs, file, JSON.stringify(data));
  return true;
});

handle('dialog:pickTable', async (_e, title) => {
  const label = title || 'Choose a spreadsheet';
  const r = await dialog.showOpenDialog(win, {
    title: label,
    message: label,   // macOS shows `message`, not `title`
    defaultPath: app.getPath('downloads'),
    filters: [{ name: 'Excel or CSV', extensions: ['xlsx', 'xlsm', 'csv'] }, { name: 'All files', extensions: ['*'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

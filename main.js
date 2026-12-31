const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, net, protocol, screen, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('fs');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');
// pure.mjs is an ES module shared with the renderer; Electron's Node can require() it.
const { MD_EXTS, isMarkdown, toLocalPath, isExternalUrl, ensureMdExt } = require('./src/pure.mjs');

// A rejected promise nobody handles would otherwise vanish; surface it in the log.
process.on('unhandledRejection', (err) => console.error('unhandled rejection:', err));

// smr-doc:// serves the images a document references by relative path. The
// renderer is sandboxed and has no file: access, so main reads them on its behalf.
// Schemes have to be registered before the app is ready.
protocol.registerSchemesAsPrivileged([{ scheme: 'smr-doc', privileges: { standard: true, secure: true } }]);

// One entry per open window, keyed by webContents id. Each window owns its own tabs, so
// everything that depends on them is tracked per window:
//   win         the BrowserWindow
//   ready       the page has loaded and can take tabs:open
//   pending     files asked for before it was ready
//   incoming    tabs moved from other windows, by id, until the page has taken them in
//   focusOrder  higher means focused more recently; stands in for stacking order
//   docs        paths its tabs have open; drives the watchers and the smr-doc:// check
//   dirtyCount  mirrored from the renderer so the close handler stays synchronous
//   forceClose  the user has settled this window's unsaved work; let it close
//   mergeInto   id of the window to hand all tabs to once loaded (Merge All Windows)
//   settle      resolver for a quit that is waiting on this window's unsaved-work prompt
const windows = new Map();
let focusCount = 0;
let nextMoveId = 1;
let lastFocused = null;      // state of the window the user was last in
let launchPaths = [];        // files asked for before the app could make a window (Finder launch)

const watchers = new Map();      // path -> { close() }: an fs.FSWatcher or a poller
const watchDebounce = new Map(); // path -> timeout handle

// The reader only deals in Markdown; MD_EXTS (src/pure.mjs) drives both these dialog
// filters and the per-path extension check used at every entry point.
const FILE_FILTERS = [{ name: 'Markdown', extensions: MD_EXTS }];

const REPO_URL = 'https://github.com/SWDesertPenguin/SMR';

// --- Settings --------------------------------------------------------------

// User preferences live in one JSON file in userData. Everything here is
// synchronous and best-effort: a missing, unreadable or malformed file reads as {}
// and a failed write is logged, so a bad settings file never stops the app starting.
function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

// Merge `partial` into what is on disk. Written beside the target and renamed over
// it so a crash mid-write can't leave a half-written settings file.
function writeSettings(partial) {
  try {
    const file = settingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...readSettings(), ...partial }, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error('writing settings failed:', err);
  }
}

// Every existing Markdown file named in an argv, as absolute paths. Skips the
// '.' app-dir argument of `electron .` and any flag, and keeps all matches so
// `smr a.md b.md` opens both.
function markdownArgs(argv, cwd) {
  return argv
    .map((a) => toLocalPath(a, fileURLToPath))
    .filter((a) => a && a !== '.' && !a.startsWith('-'))
    .map((a) => path.resolve(cwd, a))
    .filter((p) => isMarkdown(p) && fs.existsSync(p));
}

// Open http(s)/mailto links in the system browser; ignore anything else.
function openExternalUrl(url) {
  if (isExternalUrl(url)) {
    shell.openExternal(url).catch((err) => console.error('openExternal failed:', err));
  }
}

// The --bg values from styles.css. The window shows this color until the page
// paints, so it has to match the theme or dark users get a white flash.
const BG_LIGHT = '#ffffff';
const BG_DARK = '#0d1117';

const MIN_WIDTH = 480;
const MIN_HEIGHT = 360;

// The saved window rectangle if it is still usable, otherwise null. A display that
// was unplugged or rearranged since the last run can leave it off screen.
// getDisplayMatching always answers (with the nearest display when nothing
// overlaps), so the overlap with that display's work area has to be checked here.
function usableBounds(saved) {
  if (!saved || typeof saved !== 'object') return null;
  const { x, y, width, height } = saved;
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return null;
  const wa = screen.getDisplayMatching({ x, y, width, height }).workArea;
  const overlaps = x < wa.x + wa.width && x + width > wa.x && y < wa.y + wa.height && y + height > wa.y;
  return overlaps ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : null;
}

// Remember where the window was (its restored size if it is maximized) and whether
// it was maximized, for the next launch. With several windows the last one closed wins.
function saveWindowState(win) {
  writeSettings({ windowBounds: win.getNormalBounds(), maximized: win.isMaximized() });
}

const stateOf = (evt) => windows.get(evt.sender.id);

// The window a menu item or an app-level event should act on.
function currentState() {
  const focused = BrowserWindow.getFocusedWindow();
  return (focused && windows.get(focused.webContents.id)) || lastFocused || [...windows.values()][0] || null;
}

// A message box on `win`, or a free-standing one when there is no window to attach to.
function showMessageBox(win, options) {
  return win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

const CASCADE_PX = 30;
const DEFAULT_SIZE = { width: 1100, height: 800 };

// Where a window opened from another one goes: the same size, stepped down and right,
// or with its tab strip under the cursor when a tab was dropped there. Kept inside the
// work area of the display it lands on.
function placeBeside(source, atCursor) {
  const from = source ? source.win.getNormalBounds() : { x: 0, y: 0, ...DEFAULT_SIZE };
  const cursor = screen.getCursorScreenPoint();
  const x = atCursor ? cursor.x - 100 : from.x + CASCADE_PX;
  const y = atCursor ? cursor.y - 90 : from.y + CASCADE_PX;
  const wa = (atCursor ? screen.getDisplayNearestPoint(cursor) : screen.getDisplayMatching({ ...from, x, y })).workArea;
  const width = Math.min(from.width, wa.width);
  const height = Math.min(from.height, wa.height);
  return {
    x: Math.max(wa.x, Math.min(x, wa.x + wa.width - width)),
    y: Math.max(wa.y, Math.min(y, wa.y + wa.height - height)),
    width,
    height
  };
}

// Open a window. `paths` are files to open in it, and `atCursor` puts it where a tab was
// dropped. The first window comes back
// where the last session left it; later ones open beside the current one.
function createWindow({ paths = [], atCursor = false } = {}) {
  const settings = readSettings();
  const first = windows.size === 0;
  // Same order the renderer uses, minus localStorage, which main can't see: a user
  // migrating from it gets the OS color for one launch, then the saved theme.
  const dark = settings.theme === 'dark' || (settings.theme !== 'light' && nativeTheme.shouldUseDarkColors);
  const win = new BrowserWindow({
    ...DEFAULT_SIZE,
    // Saved bounds go to the constructor so the window opens in place, not after a jump.
    ...(first ? usableBounds(settings.windowBounds) : placeBeside(currentState(), atCursor)),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    backgroundColor: dark ? BG_DARK : BG_LIGHT,
    title: 'SMR',
    icon: path.join(__dirname, process.platform === 'win32' ? 'icon-dark.ico' : 'icon-dark.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  const contents = win.webContents;
  const id = contents.id; // read now: webContents is gone by the time 'closed' fires
  const state = { win, ready: false, pending: [...paths], incoming: new Map(), focusOrder: ++focusCount, docs: new Set(), dirtyCount: 0, forceClose: false, settle: null, mergeInto: null };
  windows.set(id, state);
  lastFocused = state;
  win.on('focus', () => {
    lastFocused = state;
    state.focusOrder = ++focusCount;
  });

  if (first && settings.maximized === true) win.maximize();

  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  // tabs:open sent before the page loads is dropped (the renderer has not
  // registered its listener yet), so queued paths are flushed once it has.
  contents.on('did-start-loading', () => { state.ready = false; });
  contents.on('did-finish-load', () => {
    state.ready = true;
    state.incoming.forEach((move) => contents.send('tab:adopt', move.message));
    state.pending.splice(0).forEach((p) => pushOpen(state, p));
    if (state.mergeInto !== null) contents.send('window:merge-into', state.mergeInto);
    state.mergeInto = null;
  });

  // Open external links in the system browser instead of replacing the app.
  contents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (url !== contents.getURL()) {
      event.preventDefault();
      openExternalUrl(url);
    }
  });

  // A dead renderer leaves a blank window with the user's tabs gone. Say why
  // instead of failing silently, then reload so the window is usable again.
  contents.on('render-process-gone', (_event, details) => {
    console.error('render-process-gone:', details);
    settleWindow(state, false);
    for (const moveId of [...state.incoming.keys()]) finishMove(state, moveId, false);
    dialog.showErrorBox('SMR stopped unexpectedly', `The window's process exited (${details.reason}). SMR will reload it; unsaved changes in open tabs are lost.`);
    if (!win.isDestroyed()) win.reload();
  });

  // Intercept close when tabs are unsaved. dirtyCount (mirrored from the renderer
  // via app:dirty) lets us decide synchronously whether to intercept at all; the
  // renderer then drives the Save All / Don't Save / Cancel flow and calls back
  // via app:force-quit so it can reuse the same save logic the tabs already use.
  win.on('close', (event) => {
    saveWindowState(win); // first, so a cancelled or intercepted close still records it
    if (state.forceClose || state.dirtyCount === 0) return;
    event.preventDefault();
    contents.send('app:quit-requested');
  });

  win.on('closed', () => {
    windows.delete(id);
    if (lastFocused === state) lastFocused = null;
    settleWindow(state, true);
    for (const moveId of [...state.incoming.keys()]) finishMove(state, moveId, false);
    setDropTarget(null);
    syncWatchers();
  });
  return state;
}

// Hand a tab to a window, now or once its page has loaded. Resolves true when that
// window has it. Only then does the one it came from drop its copy, so a failure on the
// way can't lose unsaved text.
function moveTabTo(state, tab, activate) {
  const id = nextMoveId++;
  const message = { id, tab, activate };
  // The tab's images are requested before its new window reports its paths.
  if (tab.path) state.docs.add(tab.path);
  return new Promise((done) => {
    state.incoming.set(id, { message, done });
    if (state.ready) state.win.webContents.send('tab:adopt', message);
  });
}

function finishMove(state, id, ok) {
  const move = state.incoming.get(id);
  state.incoming.delete(id);
  if (move) move.done(ok);
}

// The window a tab dragged out of `source` is over, or null. The source has focus during
// the drag, so anywhere it covers is its own; elsewhere the most recently used wins.
function windowUnderCursor(source) {
  const { x, y } = screen.getCursorScreenPoint();
  const under = ({ win }) => {
    const b = win.getBounds();
    return win.isVisible() && !win.isMinimized() && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
  };
  if (under(source)) return null;
  return [...windows.values()].filter((s) => s !== source && under(s)).sort((a, b) => b.focusOrder - a.focusOrder)[0] || null;
}

// Highlight the window a dragged tab would land in, and clear the previous one.
let dropTarget = null;
function setDropTarget(state) {
  if (state === dropTarget) return;
  const show = (s, on) => { if (s && !s.win.isDestroyed()) s.win.webContents.send('tab:drop-hint', on); };
  show(dropTarget, false);
  show(state, true);
  dropTarget = state;
}

// --- Reading -------------------------------------------------------------

// Read a file for display in a tab. The md-only rule is enforced here so every
// entry point (dialog, drag-drop, launch arg, recent docs) is covered, not just
// the open dialog's filter.
function readForTab(state, filePath) {
  if (!isMarkdown(filePath)) {
    return { error: `Not a Markdown file: ${path.basename(filePath)}` };
  }
  // Resolve once here so every path the renderer sees is absolute and normalized;
  // the renderer dedupes tabs and matches watcher events by comparing these.
  const abs = path.resolve(filePath);
  try {
    const content = fs.readFileSync(abs, 'utf8');
    app.addRecentDocument(abs);
    // The renderer's watch:set arrives separately and can land after its first
    // image request, so the doc is registered here as well, where it is handed out.
    state.docs.add(abs);
    return { path: abs, name: path.basename(abs), content };
  } catch (err) {
    return { error: err.message };
  }
}

function pushOpen(state, filePath) {
  const r = readForTab(state, filePath);
  if (r.error) {
    dialog.showErrorBox('Could not open file', `${filePath}\n\n${r.error}`);
    return;
  }
  if (!state.win.isDestroyed()) state.win.webContents.send('tabs:open', [r]);
}

// Open files as tabs in the window the user was last in, or queue them for its
// did-finish-load flush. On macOS the app can outlive its last window, so a request
// that arrives then also has to bring a window back.
function openPaths(paths) {
  if (paths.length === 0) return;
  const state = currentState();
  if (state?.ready) paths.forEach((p) => pushOpen(state, p));
  else if (state) state.pending.push(...paths);
  else if (app.isReady()) createWindow({ paths });
  else launchPaths.push(...paths);
}

// --- Watching ------------------------------------------------------------

function stopWatching(filePath) {
  const w = watchers.get(filePath);
  if (w) {
    w.close();
    watchers.delete(filePath);
  }
  const t = watchDebounce.get(filePath);
  if (t) {
    clearTimeout(t);
    watchDebounce.delete(filePath);
  }
}

// Send a file event to every window that has the file open.
function notifyDocWindows(filePath, channel, payload) {
  for (const { win, docs } of windows.values()) {
    if (docs.has(filePath) && !win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

const WATCH_DEBOUNCE_MS = 120;
const GONE_RETRIES = 5;
const GONE_RETRY_MS = 200;

// Look at a watched file once the burst of events has settled. A save that
// replaces the file leaves nothing at the path for a moment, so a miss is retried
// before the file is reported gone. The pending timer lives in watchDebounce, so
// a new event or stopWatching() cancels it.
function scheduleCheck(filePath, eventType, delay, attempt) {
  const prev = watchDebounce.get(filePath);
  if (prev) clearTimeout(prev);
  watchDebounce.set(filePath, setTimeout(() => {
    watchDebounce.delete(filePath);
    if (!fs.existsSync(filePath)) {
      if (attempt < GONE_RETRIES) {
        scheduleCheck(filePath, eventType, GONE_RETRY_MS, attempt + 1);
        return;
      }
      // Gone for good: drop the stale watcher and tell the renderer so the tab
      // can say so. A later save re-arms watching through watch:set.
      stopWatching(filePath);
      notifyDocWindows(filePath, 'file:gone', { path: filePath });
      return;
    }
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      notifyDocWindows(filePath, 'file:changed', { path: filePath, content });
    } catch (_) { /* transient read error during save; ignore */ }
    // Atomic saves replace the inode, and a file that vanished and came back is a
    // new one, so in both cases the original watch is now stale.
    if (eventType === 'rename' || attempt > 0) {
      stopWatching(filePath);
      if (fs.existsSync(filePath)) startWatching(filePath);
    }
  }, delay));
}

const POLL_INTERVAL_MS = 2000;

// Fallback for files fs.watch can't handle: compare the file's stats on a timer.
function startPolling(filePath) {
  const onStat = (curr, prev) => {
    // Reading the file can touch its atime, so only mtime and size count. A missing
    // file reports zeroed stats, the first time with prev zeroed too.
    if (curr.mtimeMs !== 0 && curr.mtimeMs === prev.mtimeMs && curr.size === prev.size) return;
    scheduleCheck(filePath, 'change', WATCH_DEBOUNCE_MS, 0);
  };
  fs.watchFile(filePath, { interval: POLL_INTERVAL_MS }, onStat);
  watchers.set(filePath, { close: () => fs.unwatchFile(filePath, onStat) });
}

function startWatching(filePath) {
  try {
    // Debounce: editors often fire several events per save.
    const w = fs.watch(filePath, (eventType) => {
      scheduleCheck(filePath, eventType, WATCH_DEBOUNCE_MS, 0);
    });
    // The try/catch only sees synchronous failures. A watch can also fail later
    // (UNKNOWN on network shares that can't report changes, EPERM when the folder
    // goes away), which arrives as an 'error' event; with no listener that is an
    // uncaught exception and Electron shows its main-process error dialog.
    w.on('error', (err) => {
      console.error('watch failed, polling instead:', err);
      w.close();
      if (watchers.get(filePath) === w) startPolling(filePath);
    });
    watchers.set(filePath, w);
  } catch (err) {
    console.error('watch failed, polling instead:', err);
    startPolling(filePath);
  }
}

// Reconcile the watchers to the files open across all windows. Two windows can have the
// same file open, so one of them closing it must not stop the other's updates.
function syncWatchers() {
  const wanted = new Set([...windows.values()].flatMap((s) => [...s.docs]));
  for (const filePath of [...watchers.keys()]) {
    if (!wanted.has(filePath)) stopWatching(filePath);
  }
  for (const filePath of wanted) {
    if (!watchers.has(filePath)) startWatching(filePath);
  }
}

// --- Local assets --------------------------------------------------------

const ASSET_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);

// True when target is strictly below dir. path.relative compares case-insensitively
// on win32, and testing the relative form (rather than a string prefix) keeps a
// sibling like `docs-evil` from passing as being inside `docs`.
function isInside(dir, target) {
  const rel = path.relative(dir, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const isOpenDoc = (doc) => [...windows.values()].some((s) => s.docs.has(doc));

// Map an smr-doc request to an image file on disk, or null if it must be refused.
// `doc` has to be a document some window has open and `rel` is the src exactly as
// written in the Markdown, so it is still percent-encoded and may carry a query or
// fragment. Containment is decided on the resolved string before any fs access, so
// a //host/share reference never makes the OS reach out.
function resolveDocAsset(doc, rel) {
  if (typeof doc !== 'string' || typeof rel !== 'string' || !isOpenDoc(doc)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rel.replace(/[?#][\s\S]*$/, ''));
  } catch (_) {
    return null;
  }
  const dir = path.dirname(doc);
  const target = path.resolve(dir, decoded);
  if (!isInside(dir, target)) return null;
  if (!ASSET_EXTS.has(path.extname(target).slice(1).toLowerCase())) return null;
  return target;
}

async function handleDocAsset(request) {
  const refuse = () => new Response('', { status: 403 });
  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return refuse();
  }
  if (url.hostname !== 'local') return refuse();
  const file = resolveDocAsset(url.searchParams.get('doc'), url.searchParams.get('rel'));
  if (!file) return refuse();
  try {
    return await net.fetch(pathToFileURL(file).toString());
  } catch (_) {
    return new Response('', { status: 404 }); // missing or unreadable: a broken image, not an error
  }
}

// --- IPC from renderer ---------------------------------------------------

// Electron 43+ opens dialogs in Downloads unless defaultPath is set, so the last folder is kept here.
let lastDialogDir;

async function chooseFiles(win) {
  const options = {
    title: 'Open Markdown File',
    defaultPath: lastDialogDir,
    properties: ['openFile', 'multiSelections'],
    filters: FILE_FILTERS
  };
  const { canceled, filePaths } = await (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));
  if (canceled || filePaths.length === 0) return [];
  lastDialogDir = path.dirname(filePaths[0]);
  return filePaths;
}

ipcMain.handle('dialog:open', async (evt) => {
  const state = stateOf(evt);
  if (!state) return { files: [] };
  const files = [];
  for (const p of await chooseFiles(state.win)) {
    const r = readForTab(state, p);
    if (r.error) dialog.showErrorBox('Could not open file', `${p}\n\n${r.error}`);
    else files.push(r);
  }
  return { files };
});

async function openInNewWindow() {
  const paths = await chooseFiles(currentState()?.win);
  if (paths.length > 0) createWindow({ paths });
}

// Move a tab out of the window that sends it, unsaved text included. It goes to window
// `into` when one is named (Merge All Windows), to the window under the cursor when it was
// `dropped` on one, and otherwise to a new window, unless it is the sender's `only` tab
// and already has a window to itself.
ipcMain.handle('tab:move', async (evt, { tab, dropped, only, into } = {}) => {
  const source = stateOf(evt);
  if (!source || !tab || typeof tab.text !== 'string' || typeof tab.saved !== 'string' || typeof tab.name !== 'string') return false;
  if (tab.path !== null && !isMarkdown(tab.path)) return false;
  if (into !== undefined) {
    const target = windows.get(into);
    return target && target !== source ? moveTabTo(target, tab, false) : false;
  }
  const target = dropped === true ? windowUnderCursor(source) : null;
  if (!target && only === true) return false;
  const state = target || createWindow({ atCursor: dropped === true });
  const moved = await moveTabTo(state, tab, true);
  if (moved && target && !target.win.isDestroyed()) target.win.focus();
  return moved;
});

// The window a tab was sent to has taken it in, or refused it because both windows hold
// different unsaved edits to the same file.
ipcMain.on('tab:adopted', (evt, { id, ok } = {}) => {
  const state = stateOf(evt);
  const move = state?.incoming.get(id);
  if (!move) return;
  finishMove(state, id, ok === true);
  if (ok === true) return;
  showMessageBox(state.win, {
    type: 'warning',
    message: `${move.message.tab.name} was not moved`,
    detail: 'Both windows have different unsaved changes to this file. Save or close it in one of them, then try again.'
  }).catch(() => {});
});

// A tab is being dragged outside its window, or the drag is over.
ipcMain.on('tab:drag', (evt, active) => {
  const source = stateOf(evt);
  setDropTarget(source && active === true ? windowUnderCursor(source) : null);
});

// Pull every other window's tabs into the current one. Each window hands its tabs over
// itself and closes when it has none left.
function mergeWindows() {
  const target = currentState();
  if (!target) return;
  const id = target.win.webContents.id;
  for (const state of windows.values()) {
    if (state === target) continue;
    if (state.ready) state.win.webContents.send('window:merge-into', id);
    else state.mergeInto = id; // still loading; it follows once it has its tabs
  }
}

// Drag-and-drop hands us a path; we centralize read + the md-only check here.
ipcMain.handle('file:open-path', (evt, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { error: 'Invalid path' };
  const r = readForTab(stateOf(evt), filePath);
  if (r.error) dialog.showErrorBox('Could not open file', `${filePath}\n\n${r.error}`);
  return r;
});

// A relative Markdown link clicked in the preview. The target resolves against the
// folder of the document that holds the link and goes through readForTab, so the
// md-only rule and the payload shape are the same as every other way of opening a
// file. Failures get the same dialog as a bad drop, since a dead link that does
// nothing looks like a broken button.
ipcMain.handle('file:open-relative', (evt, req) => {
  const { docPath, href } = req || {};
  if (typeof docPath !== 'string' || !path.isAbsolute(docPath) || typeof href !== 'string') {
    return { error: 'Invalid link' };
  }
  const fail = (message) => {
    dialog.showErrorBox('Could not open link', `${href}\n\n${message}`);
    return { error: message };
  };
  let target;
  try {
    target = decodeURIComponent(href.replace(/[?#][\s\S]*$/, ''));
  } catch (_) {
    return fail('The link is not a valid path.');
  }
  // //host/share (or \\host\share) would have the OS contact that host to read it.
  if (/^[\\/]{2}/.test(target)) return fail('Links to network paths are not opened.');
  const abs = path.resolve(path.dirname(docPath), target);
  if (!isMarkdown(abs)) return fail(`Not a Markdown file: ${path.basename(abs)}`);
  if (!fs.existsSync(abs)) return fail(`File not found: ${abs}`);
  const r = readForTab(stateOf(evt), abs);
  if (r.error) return fail(r.error);
  return r;
});

// Same md-only invariant as readForTab: never read or write a non-Markdown path,
// even though the renderer only ever passes paths it already opened.
ipcMain.handle('file:read', (_evt, filePath) => {
  if (!isMarkdown(filePath)) return { error: `Not a Markdown file: ${filePath}` };
  try {
    return { content: fs.readFileSync(filePath, 'utf8') };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('file:save', (_evt, { path: filePath, content }) => {
  if (!isMarkdown(filePath) || typeof content !== 'string') return { error: 'Invalid save request' };
  try {
    fs.writeFileSync(filePath, content, 'utf8');
    return { ok: true };
  } catch (err) {
    dialog.showErrorBox('Could not save file', `${filePath}\n\n${err.message}`);
    return { error: err.message };
  }
});

ipcMain.handle('dialog:save', async (evt, { content, name }) => {
  const state = stateOf(evt);
  if (!state) return { canceled: true };
  const fileName = name || 'Untitled.md';
  const { canceled, filePath } = await dialog.showSaveDialog(state.win, {
    title: 'Save Markdown File',
    defaultPath: path.isAbsolute(fileName) ? fileName : path.join(lastDialogDir || '', fileName),
    filters: FILE_FILTERS
  });
  if (canceled || !filePath) return { canceled: true };
  lastDialogDir = path.dirname(filePath);
  // Enforce a Markdown extension even if the user typed a bare name.
  const out = path.resolve(ensureMdExt(filePath));
  try {
    fs.writeFileSync(out, content, 'utf8');
    app.addRecentDocument(out);
    state.docs.add(out); // the tab re-renders with this path before watch:set lands
    return { path: out, name: path.basename(out) };
  } catch (err) {
    dialog.showErrorBox('Could not save file', `${out}\n\n${err.message}`);
    return { error: err.message };
  }
});

// The renderer reports every path it has open whenever that set changes.
ipcMain.handle('watch:set', (evt, paths) => {
  const state = stateOf(evt);
  if (!state) return;
  // Moved tabs are registered before the page knows about them; keep them until they land.
  const incoming = [...state.incoming.values()].map((move) => move.message.tab.path);
  state.docs = new Set((Array.isArray(paths) ? paths : []).concat(incoming).filter((p) => typeof p === 'string' && p && isMarkdown(p)));
  syncWatchers();
});

// Both unsaved-changes prompts list their buttons in this order (Save, Don't Save,
// Cancel); the clicked index is mapped to the name the renderer switches on.
const CHOICES = ['save', 'discard', 'cancel'];

ipcMain.handle('dialog:confirm-close', async (evt, name) => {
  const { response } = await showMessageBox(stateOf(evt)?.win, {
    type: 'warning',
    buttons: ['Save', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    message: `Save changes to ${name}?`,
    detail: "Your changes will be lost if you don't save them."
  });
  return CHOICES[response];
});

// Reload throws away the tab's unsaved edits, so Cancel is the default and the Esc
// answer. The renderer used window.confirm, which blocks the whole page.
ipcMain.handle('dialog:confirm-reload', async (evt, name) => {
  const { response } = await showMessageBox(stateOf(evt)?.win, {
    type: 'warning',
    buttons: ['Reload', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `Reload ${String(name)} from disk?`,
    detail: 'Your unsaved changes will be discarded.'
  });
  return response === 0;
});

ipcMain.handle('dialog:confirm-quit', async (evt, n) => {
  const { response } = await showMessageBox(stateOf(evt)?.win, {
    type: 'warning',
    buttons: ['Save All', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    message: 'You have unsaved changes.',
    detail: `${n} file(s) have unsaved changes. Save before closing?`
  });
  return CHOICES[response];
});

ipcMain.handle('shell:open-external', (_evt, url) => openExternalUrl(url));

// The one synchronous IPC in the app. The preload asks once at load so the page
// knows its theme before it first paints. systemDark, repoUrl and version ride along
// in the payload but are never stored, and they follow the spread so a hand-edited
// settings file can't override them. returnValue is always set: leaving it unset
// blocks the renderer.
ipcMain.on('settings:get', (event) => {
  const fixed = { repoUrl: REPO_URL, version: app.getVersion() };
  let payload;
  try {
    payload = { ...readSettings(), systemDark: nativeTheme.shouldUseDarkColors, ...fixed };
  } catch (_) {
    payload = { systemDark: false, ...fixed };
  }
  event.returnValue = payload;
});

// Settings the renderer may change. The rest of the file (window bounds, skipped
// update version) belongs to main, so the page can't rewrite it.
const RENDERER_SETTINGS = {
  theme: (v) => v === 'light' || v === 'dark'
};

ipcMain.handle('settings:set', (evt, partial) => {
  if (!partial || typeof partial !== 'object' || Array.isArray(partial)) return;
  const accepted = {};
  for (const [key, value] of Object.entries(partial)) {
    if (Object.hasOwn(RENDERER_SETTINGS, key) && RENDERER_SETTINGS[key](value)) accepted[key] = value;
  }
  if (Object.keys(accepted).length === 0) return;
  writeSettings(accepted);
  for (const [id, { win }] of windows) {
    if (id !== evt.sender.id && !win.isDestroyed()) win.webContents.send('settings:changed', accepted);
  }
});

ipcMain.on('app:dirty', (evt, n) => {
  const state = stateOf(evt);
  if (!state) return;
  const count = Number(n) || 0;
  // An edit made after this window was settled, while a quit was still asking about
  // another one, is new work and has to be asked about too.
  if (count > state.dirtyCount) state.forceClose = false;
  state.dirtyCount = count;
});

// The renderer has finished its save/discard decision and its window may go. During a
// quit the other windows still have to be asked, so the answer goes back to that flow;
// otherwise setting forceClose makes the close handler fall through on the re-close.
ipcMain.on('app:force-quit', (evt) => {
  const state = stateOf(evt);
  if (!state) return;
  if (state.settle) {
    settleWindow(state, true);
    return;
  }
  state.forceClose = true;
  state.win.close();
});

// The user cancelled the Save All / Don't Save / Cancel prompt, or a save failed.
ipcMain.on('app:quit-cancelled', (evt) => {
  const state = stateOf(evt);
  if (state) settleWindow(state, false);
});

function settleWindow(state, ok) {
  const settle = state.settle;
  state.settle = null;
  if (settle) settle(ok);
}

const nextUnsettled = () => [...windows.values()].find((s) => s.dirtyCount > 0 && !s.forceClose && !s.win.isDestroyed());

// Ask about unsaved work one window at a time, then call `proceed`. Nothing closes until
// every window has answered, and a cancel in any of them leaves them all open. The
// other windows stay editable meanwhile, so it keeps going until none has work left.
let settling = false;
async function settleAllThen(proceed) {
  if (settling) return;
  settling = true;
  try {
    for (let state = nextUnsettled(); state; state = nextUnsettled()) {
      if (state.win.isMinimized()) state.win.restore();
      state.win.focus();
      const ok = await new Promise((resolve) => {
        state.settle = resolve;
        state.win.webContents.send('app:quit-requested');
      });
      if (!ok) {
        windows.forEach((s) => { s.forceClose = false; });
        return;
      }
      state.forceClose = true;
    }
  } finally {
    settling = false;
  }
  proceed();
}

// --- Auto-update -----------------------------------------------------------

// Every GitHub release built by .github/workflows/release.yml ships a
// latest.yml / latest-linux.yml / latest-mac.yml feed alongside the installers;
// electron-updater reads that feed to find newer *published* releases (drafts
// stay invisible to it, matching that workflow's review-then-publish flow).
// Set by the menu item and cleared once the check reaches a terminal state:
// "up to date", a download finished, or an error. It deliberately stays set
// while a download the user asked for is in flight, so a failed download shows
// an error box instead of vanishing after the "found, downloading" message.
let manualUpdateCheck = false;

// The three update capabilities, kept as predicates so initAutoUpdater and the
// menu item can't drift apart the way two inline platform checks would.

// Is there an update feed to read at all? The portable .exe has no install
// location, so it never checks.
function hasUpdateFeed() {
  return app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;
}

// Can this build apply an update itself? electron-updater picks the installer
// backend per platform: NsisUpdater on Windows, and on Linux AppImage/Deb/Rpm
// chosen from the `package-type` marker electron-builder writes into deb and rpm
// packages. macOS is excluded because unsigned builds fail Squirrel.Mac's
// signature check (see the release workflow's CSC_IDENTITY_AUTO_DISCOVERY note),
// so mac only checks for a newer version and links the release page.
function canSelfUpdate() {
  return process.platform === 'win32' || process.platform === 'linux';
}

// Can the install finish without the user present? deb and rpm install through
// dpkg/rpm behind a graphical sudo prompt, so their install has to stay tied to
// a button the user just pressed — a root-password dialog appearing on its own
// mid-quit is not acceptable. Windows and AppImage need no elevation.
function canInstallUnattended() {
  return canSelfUpdate() && (process.platform === 'win32' || !!process.env.APPIMAGE);
}

function initAutoUpdater() {
  if (!hasUpdateFeed()) return;

  autoUpdater.autoDownload = canSelfUpdate();
  autoUpdater.autoInstallOnAppQuit = canInstallUnattended();

  autoUpdater.on('update-available', (info) => {
    if (canSelfUpdate()) {
      // Downloads silently in the background; 'update-downloaded' below prompts
      // to restart. Only say something now if the user explicitly asked, and
      // leave manualUpdateCheck set so a failed download is reported too.
      if (manualUpdateCheck) {
        showMessageBox(currentState()?.win, {
          type: 'info',
          message: `SMR ${info.version} found`,
          detail: "Downloading in the background. You'll be prompted to restart once it's ready."
        }).catch(() => {});
      }
    } else {
      // A version the user chose to skip stays quiet on automatic checks; a manual
      // check always shows it. Read fresh so a skip made earlier this run counts.
      if (!manualUpdateCheck && info.version === readSettings().skippedVersion) return;
      showMessageBox(currentState()?.win, {
        type: 'info',
        message: `SMR ${info.version} is available`,
        detail: "Auto-install isn't supported on this platform yet. Download it from GitHub?",
        buttons: ['View Release', 'Later', 'Skip This Version'],
        defaultId: 0,
        cancelId: 1 // Esc or closing the box is "Later", never a skip
      }).then(({ response }) => {
        if (response === 0) openExternalUrl(`${REPO_URL}/releases/latest`);
        else if (response === 2) writeSettings({ skippedVersion: info.version });
      }).catch(() => {});
      manualUpdateCheck = false;
    }
  });

  autoUpdater.on('update-not-available', () => {
    if (manualUpdateCheck) {
      showMessageBox(currentState()?.win, {
        type: 'info',
        message: "You're up to date",
        detail: `SMR ${app.getVersion()} is the latest version.`
      }).catch(() => {});
    }
    manualUpdateCheck = false;
  });

  autoUpdater.on('error', (err) => {
    console.error('auto-update failed:', err);
    if (manualUpdateCheck) dialog.showErrorBox('Update failed', err.message);
    manualUpdateCheck = false;
  });

  autoUpdater.on('update-downloaded', (info) => {
    manualUpdateCheck = false;
    showMessageBox(currentState()?.win, {
      type: 'info',
      message: `SMR ${info.version} is ready to install`,
      // deb/rpm hand the install to dpkg/rpm, which needs root.
      detail: canInstallUnattended()
        ? 'Restart now to finish updating?'
        : 'Restart now to finish updating? Your system will ask for your password to install the package.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      if (response !== 0) return;
      // quitAndInstall() launches the installer without giving the dirty-tab
      // prompts a chance to run, so settle every window first.
      settleAllThen(() => autoUpdater.quitAndInstall());
    }).catch(() => {});
  });

  autoUpdater.checkForUpdates().catch(() => {}); // reported via the 'error' listener above
}

function checkForUpdatesManually() {
  manualUpdateCheck = true;
  autoUpdater.checkForUpdates().catch(() => {}); // reported via the 'error' listener above
}

// --- Application menu ----------------------------------------------------

function sendMenuAction(action) {
  const state = currentState();
  if (state) state.win.webContents.send('menu:action', action);
}

async function showAbout() {
  const mod = process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
  const { response } = await showMessageBox(currentState()?.win, {
    type: 'info',
    title: 'About SMR',
    message: `SMR — Standalone Markdown Reader & Editor  (v${app.getVersion()})`,
    detail: `A simple desktop Markdown reader and editor.\nOpen files with ${mod}+O, edit them side-by-side, and save with ${mod}+S.`,
    buttons: ['OK', 'View on GitHub'],
    defaultId: 0,
    cancelId: 0
  });
  if (response === 1) openExternalUrl(REPO_URL);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';

  if (isMac) {
    app.setAboutPanelOptions({ applicationName: 'SMR', applicationVersion: app.getVersion(), website: REPO_URL });
  }

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New', accelerator: 'CmdOrCtrl+N', click: () => sendMenuAction('new') },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow() },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => sendMenuAction('open') },
        { label: 'Open in New Window…', accelerator: 'CmdOrCtrl+Shift+O', click: openInNewWindow },
        { label: 'Move Tab to New Window', click: () => sendMenuAction('detach-tab') },
        { label: 'Merge All Windows', click: mergeWindows },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => sendMenuAction('save') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => sendMenuAction('save-as') },
        { label: 'Reload From Disk', accelerator: 'CmdOrCtrl+R', click: () => sendMenuAction('reload') },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => sendMenuAction('close-tab') },
        // The mac close role defaults to Cmd+W, which is Close Tab above.
        isMac ? { role: 'close', accelerator: 'Shift+CmdOrCtrl+W' } : { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Dark Mode', accelerator: 'CmdOrCtrl+D', click: () => sendMenuAction('toggle-theme') },
        { label: 'Toggle Table of Contents', accelerator: 'CmdOrCtrl+T', click: () => sendMenuAction('toggle-toc') },
        { label: 'Cycle Layout (Split / Preview / Editor)', accelerator: 'CmdOrCtrl+E', click: () => sendMenuAction('toggle-layout') },
        { label: 'Toggle Full-Width Preview', accelerator: 'CmdOrCtrl+Shift+E', click: () => sendMenuAction('toggle-full-width') },
        { label: 'Load Remote Images', click: () => sendMenuAction('toggle-remote-images') },
        { type: 'separator' },
        { label: 'Next Tab', accelerator: 'CmdOrCtrl+PageDown', click: () => sendMenuAction('next-tab') },
        { label: 'Previous Tab', accelerator: 'CmdOrCtrl+PageUp', click: () => sendMenuAction('prev-tab') },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }])
      ]
    },
    ...(isMac ? [{ role: 'windowMenu' }] : []),
    {
      role: 'help',
      submenu: [
        { label: 'Help & Keyboard Shortcuts', accelerator: 'CmdOrCtrl+/', click: () => sendMenuAction('help') },
        { label: 'SMR on GitHub', click: () => openExternalUrl(REPO_URL) },
        { label: 'Report an Issue', click: () => openExternalUrl(`${REPO_URL}/issues`) },
        { type: 'separator' },
        {
          label: 'Check for Updates…',
          enabled: hasUpdateFeed(),
          click: checkForUpdatesManually
        },
        // The mac app menu has its own About item, fed by setAboutPanelOptions above.
        ...(isMac ? [] : [{ label: 'About SMR', click: showAbout }])
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- App lifecycle -------------------------------------------------------

// One running SMR owns every window and watcher. A second launch hands over to it
// through 'second-instance' and exits: files (another .md from the file manager,
// `smr b.md`) open as tabs in the current window, and a bare launch opens a new window.
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) app.quit();

app.on('second-instance', (_event, argv, cwd) => {
  // cwd is the second process's directory, which is what its relative args mean.
  const paths = markdownArgs(argv, cwd);
  if (!app.isReady()) { // still starting: the first window will take them
    launchPaths.push(...paths);
    return;
  }
  if (paths.length === 0) {
    createWindow();
    return;
  }
  const win = currentState()?.win;
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
  openPaths(paths);
});

// Quitting closes every window, so all their unsaved work is settled before any goes.
app.on('before-quit', (event) => {
  if (!nextUnsettled()) return;
  event.preventDefault();
  settleAllThen(() => app.quit());
});

app.whenReady().then(() => {
  if (!gotInstanceLock) return;
  protocol.handle('smr-doc', handleDocAsset);
  buildMenu();

  // Files named on the command line join any paths open-file already collected on a
  // Finder launch, so everything opens from one window.
  createWindow({ paths: [...launchPaths.splice(0), ...markdownArgs(process.argv, process.cwd())] });
  initAutoUpdater();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((err) => {
  console.error('startup failed:', err);
  dialog.showErrorBox('SMR failed to start', String(err));
  app.exit(1);
});

// macOS: open file from Finder / file association. On a Finder launch this fires
// before 'ready', so the path is queued; the single whenReady handler above
// creates the window and opens it. Creating a window here too would give two.
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  openPaths([filePath]);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

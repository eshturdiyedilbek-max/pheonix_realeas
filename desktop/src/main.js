// Phoenix for Windows, macOS and Linux.
// The window shows the Phoenix website, so the app always has the newest version of the site
// without reinstalling. It runs on Chromium everywhere: camera, microphone, video calls and the
// animations behave the same on every computer. Without internet it shows offline.html.
'use strict';

const { app, BrowserWindow, Menu, session, shell, systemPreferences, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const SITE = new URL(process.env.PHOENIX_URL || 'https://project-pheonix-ruby.vercel.app/');

// Pages the window may show itself. Everything else opens in the normal browser.
function inApp(raw) {
  let u;
  try { u = new URL(raw); } catch (e) { return false; }
  if (u.protocol === 'file:') return u.pathname.endsWith('/offline.html');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) return false;
  if (u.origin === SITE.origin) return true;
  if (u.hostname.endsWith('.trycloudflare.com')) return true;                  // the Phoenix server's own page
  if (u.hostname === 'accounts.google.com' || u.hostname === 'accounts.youtube.com') return true;   // Google sign-in
  if (u.hostname === 'github.com' && /^\/(login|session|sessions)(\/|$)/.test(u.pathname)) return true;  // GitHub sign-in
  return false;
}

// Camera, microphone and the like: only for Phoenix's own pages.
function trusted(raw) {
  try {
    const u = new URL(raw);
    return u.origin === SITE.origin || u.hostname.endsWith('.trycloudflare.com') ||
      (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname));
  } catch (e) { return false; }
}
const ALLOWED = new Set(['media', 'notifications', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection']);

// Smooth animations and video: use the graphics card wherever the driver allows it.
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
// Voice output may start without a click (the spoken translation).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Google refuses sign-in from browsers that call themselves "Electron"; look like plain Chrome.
app.userAgentFallback = app.userAgentFallback
  .replace(/\sElectron\/\S+/, '')
  .replace(new RegExp('\\s' + app.getName().replace(/[^\w]/g, '\\$&') + '\\/\\S+'), '');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;

// ---------- window size and place, remembered between launches ----------
const stateFile = () => path.join(app.getPath('userData'), 'window.json');
function loadBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const area = screen.getDisplayMatching(b).workArea;
    const visible = b.x < area.x + area.width && b.x + b.width > area.x && b.y < area.y + area.height && b.y + b.height > area.y;
    return visible ? b : { width: b.width, height: b.height, maximized: b.maximized };
  } catch (e) { return null; }
}
function saveBounds() {
  if (!win || win.isDestroyed()) return;
  try { fs.writeFileSync(stateFile(), JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() })); } catch (e) {}
}

// ---------- offline page ----------
let lastUrl = SITE.href;
function showOffline() {
  if (!win || win.isDestroyed()) return;
  win.loadFile(path.join(__dirname, 'offline.html'), { query: { to: lastUrl } });
}

function createWindow() {
  const saved = loadBounds();
  const work = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: saved?.width || Math.min(1440, Math.round(work.width * 0.86)),
    height: saved?.height || Math.min(940, Math.round(work.height * 0.9)),
    x: saved?.x, y: saved?.y,
    minWidth: 380, minHeight: 560,
    title: 'Phoenix',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    backgroundColor: '#ffffff',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false   // the camera and a call keep running while the window is in the background
    }
  });
  if (saved?.maximized) win.maximize();

  win.once('ready-to-show', () => win.show());
  // Never wait more than a few seconds for the first paint.
  setTimeout(() => { if (win && !win.isDestroyed() && !win.isVisible()) win.show(); }, 4000);

  for (const ev of ['resize', 'move', 'close']) win.on(ev, saveBounds);
  win.on('closed', () => { win = null; });

  const wc = win.webContents;
  wc.on('will-navigate', (e, url) => { if (!inApp(url)) { e.preventDefault(); openOutside(url); } });
  wc.setWindowOpenHandler(({ url }) => {
    if (trusted(url)) { wc.loadURL(url); return { action: 'deny' }; }
    openOutside(url);
    return { action: 'deny' };
  });
  wc.on('did-navigate', (e, url) => { if (!url.startsWith('file:')) lastUrl = url; });
  wc.on('did-navigate-in-page', (e, url) => { if (!url.startsWith('file:')) lastUrl = url; });
  wc.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    // -3 = the load was replaced by another one, not an error
    if (isMainFrame && code !== -3 && !url.startsWith('file:')) showOffline();
  });
  wc.on('render-process-gone', (e, d) => { if (d.reason !== 'clean-exit') setTimeout(() => wc.loadURL(lastUrl), 800); });

  wc.loadURL(SITE.href);
}

function openOutside(url) {
  if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url).catch(() => {});
}

// ---------- camera and microphone ----------
async function askSystem(types) {
  if (process.platform !== 'darwin') return true;   // Windows and Linux ask inside the page itself
  for (const t of types) {
    const kind = t === 'video' ? 'camera' : 'microphone';
    if (systemPreferences.getMediaAccessStatus(kind) !== 'granted' && !(await systemPreferences.askForMediaAccess(kind))) return false;
  }
  return true;
}

function setupPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, done, details) => {
    const url = details.requestingUrl || wc.getURL();
    if (!ALLOWED.has(permission) || !trusted(url)) return done(false);
    if (permission === 'media') {
      askSystem(details.mediaTypes?.length ? details.mediaTypes : ['video', 'audio']).then(done, () => done(false));
      return;
    }
    done(true);
  });
  ses.setPermissionCheckHandler((wc, permission, origin) => ALLOWED.has(permission) && trusted(origin));
}

// ---------- menu: keyboard shortcuts (copy, paste, zoom, reload, full screen) ----------
function setupMenu() {
  const mac = process.platform === 'darwin';
  const template = [
    ...(mac ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        // Cmd+H hides the app on a Mac, so Home gets Cmd+Shift+H there
        { label: 'Home', accelerator: mac ? 'Cmd+Shift+H' : 'Ctrl+H', click: () => win?.webContents.loadURL(SITE.href) },
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(() => {
  setupPermissions();
  setupMenu();
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

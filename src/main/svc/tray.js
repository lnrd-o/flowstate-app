// Icon next to the clock (Windows / Linux; macOS already keeps the app in the Dock when its window is closed).
// Click = show the window. Menu: open, hide, "keep running when I close the window", quit. With that option on, closing the window only hides
// it, so agents, scheduled tasks and builds go on. If the icon cannot be shown, closing quits as usual: the app never becomes unreachable.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CH } from '../../shared/ipc.js';
import { STATES, createStatusTracker, drawStatus } from './status-icons.js';

const ICON = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'tray.png');
const TEXT = {
  en: { open: 'Open FlowState', hide: 'Hide window', keep: 'Keep running when I close the window', quit: 'Quit FlowState', state: { standby: 'Standby', working: 'Working', asking: 'Needs your answer', building: 'Building firmware', done: 'Finished', failed: 'Something failed' }, title: 'FlowState is still running', body: 'Click its icon next to the clock to open it again. Right-click it to quit.' },
  es: { open: 'Abrir FlowState', hide: 'Ocultar ventana', keep: 'Seguir en segundo plano al cerrar la ventana', quit: 'Salir de FlowState', state: { standby: 'En espera', working: 'Trabajando', asking: 'Necesita tu respuesta', building: 'Compilando firmware', done: 'Terminado', failed: 'Algo falló' }, title: 'FlowState sigue abierto', body: 'Haz clic en su icono junto al reloj para volver a abrirlo. Clic derecho para salir.' },
};

export function create({ electron = {}, settings, agents, services = {}, getWindow = () => null, push = () => {}, platform = process.platform }) {
  const { app, Tray, Menu, nativeImage, Notification } = electron;
  let tray = null;
  let told = false; // the "still running" notice, once per run
  let sig = '';
  let wasBuilding = false;
  let shown = 'standby';
  let timer = null;
  const status = createStatusTracker();
  const icons = {}; // state -> picture for the clock area
  const badges = {}; // state -> picture for the taskbar button
  const tx = () => TEXT[settings.get().language === 'es' ? 'es' : 'en'];
  const win = () => { const w = getWindow(); return w && !w.isDestroyed?.() ? w : null; };

  const focused = () => { const w = win(); return !!w && w.isVisible() && !w.isMinimized() && w.isFocused(); }; // a hidden window can still report focus
  /** One picture in several sizes, so it stays sharp at any display scale. */
  const picture = (draw) => { const img = nativeImage.createEmpty(); for (const [f, px] of [[1, 16], [1.5, 24], [2, 32], [3, 48]]) img.addRepresentation({ scaleFactor: f, width: px, height: px, buffer: draw(px) }); return img; };
  function makeIcons() {
    const app64 = nativeImage.createFromPath(ICON);
    const base = {};
    for (const s of STATES) {
      icons[s] = picture((px) => drawStatus(s, px, base[px] ??= app64.resize({ width: px, height: px, quality: 'best' }).toBitmap()));
      badges[s] = s === 'standby' ? null : picture((px) => drawStatus(s, px));
    }
  }
  const seen = () => { status.seen(); refresh(); };

  function show() {
    const w = win();
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.show(); w.focus();
    sig = ''; seen(); // Windows forgets the taskbar badge of a hidden window
  }
  function hide() {
    const w = win();
    if (!tray || !w) return false;
    w.hide();
    if (!told) {
      told = true;
      try { if (Notification?.isSupported?.()) { const n = new Notification({ title: tx().title, body: tx().body, silent: true }); n.on('click', show); n.show(); } } catch { /* best effort */ }
    }
    return true;
  }
  function refresh() {
    if (!tray) return;
    const s = settings.get();
    const running = agents?.listRunning?.() ?? [];
    const building = !!services.embedded?.isBusy?.();
    if (wasBuilding && !building) { const r = services.embedded.lastResult?.(); if (r && !r.stopped) status.buildEnded(r.ok, focused()); }
    wasBuilding = building;
    const state = status.state(running, building);
    shown = state;
    const next = JSON.stringify([s.language, s.keepInBackground, state, running.length]);
    if (next === sig) return;
    sig = next;
    const x = tx();
    const label = x.state[state] + (state === 'working' && running.length > 1 ? ` (${running.length})` : '');
    tray.setImage(icons[state]);
    tray.setToolTip('FlowState - ' + label);
    if (platform === 'win32') try { win()?.setOverlayIcon?.(badges[state], badges[state] ? label : ''); } catch { /* cosmetic */ }
    tray.setContextMenu(Menu.buildFromTemplate([
      { label, enabled: false },
      { type: 'separator' },
      { label: x.open, click: show },
      { label: x.hide, click: hide },
      { type: 'separator' },
      { label: x.keep, type: 'checkbox', checked: s.keepInBackground === true, click: (it) => { push(CH.evWorkflow, { kind: 'settings', settings: settings.set({ keepInBackground: !!it.checked }) }); refresh(); } },
      { type: 'separator' },
      { label: x.quit, click: () => app.quit() },
    ]));
  }

  if (platform !== 'darwin' && Tray) {
    try {
      makeIcons();
      tray = new Tray(icons.standby);
      tray.on('click', show);
      app.on?.('browser-window-focus', seen);
      timer = setInterval(refresh, 1000); // builds and commits have no event here; nothing is redrawn while the state is the same
      timer.unref?.();
      refresh();
    } catch (e) { tray = null; console.error('[tray] not available:', e?.message ?? e); }
  }

  return {
    refresh, show, hide,
    status: () => (tray ? shown : null),
    /** Window close: true = it was hidden and the app goes on; false = quit as usual. */
    onClose: () => settings.get().keepInBackground === true && hide(),
    onAgentEvent(id, ev) { status.event(id, ev, focused()); setImmediate(refresh); },
    dispose() { clearInterval(timer); try { tray?.destroy(); } catch { /* quitting */ } tray = null; },
  };
}

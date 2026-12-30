import test from 'node:test';
// (each setup() keeps a 1 s timer that never blocks the exit)
import assert from 'node:assert/strict';
import { create } from '../../src/main/svc/tray.js';
import { STATES, createStatusTracker, drawStatus } from '../../src/main/svc/status-icons.js';

function setup({ keep = false, platform = 'win32', broken = false } = {}) {
  const st = { language: 'en', keepInBackground: keep }; const log = []; const pushed = []; const running = []; let made = null;
  class Tray { constructor() { if (broken) throw new Error('no tray'); made = this; } on(e, f) { this[e] = f; } setImage(x) { this.img = x; } setToolTip(x) { this.tip = x; } setContextMenu(m) { this.menu = m; } destroy() { log.push('destroy'); } }
  const w = { isMinimized: () => false, isVisible: () => true, isFocused: () => false, show: () => log.push('show'), focus: () => {}, hide: () => log.push('hide') };
  const svc = create({ platform, getWindow: () => w, push: (_c, e) => pushed.push(e), agents: { listRunning: () => running }, settings: { get: () => st, set: (p) => Object.assign(st, p) },
    electron: { app: { quit: () => log.push('quit') }, Tray, Menu: { buildFromTemplate: (x) => x }, nativeImage: { createFromPath: () => ({ resize: ({ width }) => ({ toBitmap: () => Buffer.alloc(width * width * 4, 255) }) }), createEmpty: () => ({ addRepresentation() {} }) } } });
  return { svc, st, log, pushed, running, tray: () => made };
}

test('closing quits by default and hides when "keep running" is on', () => {
  const a = setup(); assert.equal(a.svc.onClose(), false); assert.deepEqual(a.log, []);
  const b = setup({ keep: true }); assert.equal(b.svc.onClose(), true); assert.deepEqual(b.log, ['hide']);
  b.tray().click(); assert.deepEqual(b.log, ['hide', 'show']);
});

test('without an icon (macOS, or the desktop has none) closing never leaves an unreachable app', () => {
  assert.equal(setup({ keep: true, broken: true }).svc.onClose(), false);
  assert.equal(setup({ keep: true, platform: 'darwin' }).svc.onClose(), false);
});

test('menu: option is saved and sent to the window, quit, working count, language', () => {
  const s = setup(); const item = (re) => s.tray().menu.find((x) => re.test(x.label ?? ''));
  item(/Keep running/).click({ checked: true });
  assert.equal(s.st.keepInBackground, true); assert.equal(s.pushed[0].settings.keepInBackground, true); assert.equal(item(/Keep running/).checked, true);
  const idle = s.tray().img; s.running.push({ projectId: 'p', startedAt: 1 }); s.svc.refresh(); assert.match(s.tray().tip, /Working/); assert.notEqual(s.tray().img, idle);
  s.svc.dispose(); s.log.length = 0;

  const e = setup(); e.st.language = 'es'; e.svc.refresh(); e.tray().menu.find((x) => /Salir/.test(x.label ?? '')).click(); assert.deepEqual(e.log, ['quit']);
});

test('one state at a time, most urgent first; looking at the window clears finished / failed', () => {
  const s = createStatusTracker(); const run = [{ projectId: 'a', startedAt: 1 }];
  assert.equal(s.state([], false), 'standby');
  assert.equal(s.state(run, false), 'working');
  assert.equal(s.state(run, true), 'building');
  s.event('a', { type: 'question', live: true }, false); assert.equal(s.state(run, true), 'asking');
  s.event('a', { type: 'question-answered' }, false); assert.equal(s.state(run, false), 'working');
  s.event('a', { type: 'permission-denied' }, false); assert.equal(s.state(run, false), 'working'); // asked for when the turn ends
  s.event('a', { type: 'result', ok: true }, false); assert.equal(s.state([], false), 'asking');
  assert.equal(s.state([{ projectId: 'a', startedAt: 2 }], false), 'working'); // approved: a new turn
  s.event('a', { type: 'result', ok: true }, false); assert.equal(s.state([], false), 'done');
  assert.equal(s.state([{ projectId: 'a', startedAt: 9, state: 'committing' }], false), 'working'); assert.equal(s.state([], false), 'done'); // the auto-commit after a turn is not a new turn
  s.event('b', { type: 'error' }, false); assert.equal(s.state([], false), 'failed');
  s.seen(); assert.equal(s.state([], false), 'standby');
  s.event('a', { type: 'result', ok: true }, true); assert.equal(s.state([], false), 'standby'); // the user was looking
  s.buildEnded(false, false); assert.equal(s.state([], false), 'failed');
});

test('every state has its own picture', () => {
  const pics = STATES.map((x) => drawStatus(x, 16).toString('hex'));
  assert.equal(new Set(pics).size, STATES.length);
  assert.equal(drawStatus('done', 16, Buffer.alloc(1024, 9)).subarray(0, 4).toString('hex'), '09090909'); // the app icon stays visible
});

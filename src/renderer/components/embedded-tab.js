// Embedded tab (Settings > Embedded): firmware projects (Arduino / PlatformIO) with their build stages, compiler, linker, memory, problems,
// output and serial monitor, plus the AI actions. "Fix with AI" sends the errors to the project's agent and builds again after its change.
import { h, icon } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { activeProject } from '../lib/store.js';
import { readStore, writeStore } from '../lib/storage.js';
import { STAGES, embeddedPrompt, pct } from '../../shared/embedded.js';
import { turnEndedClean } from './queue-resend.js';
import { toast } from './modal.js';

export const MAX_FIX_ROUNDS = 3;
const BAUDS = [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600];
const LINKS = { platformio: 'https://docs.platformio.org/en/latest/core/installation/index.html', arduino: 'https://arduino.github.io/arduino-cli/latest/installation/' };
const MAX_LINES = 600;
const MAX_SERIAL = 60000;

/** Path of a build message inside the project ('' when it is outside, e.g. the framework). file is relative to the firmware folder. */
export function projectRel(dir, file) {
  const f = String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!f || /^([A-Za-z]:)?\//.test(f) || /(^|\/)(\.\.|\.pio)(\/|$)/.test(f)) return '';
  return dir ? dir + '/' + f : f;
}

/** "Fix with AI": what to do when the agent's turn ends. Pure. -> 'build' | 'wait' (it needs an approval first) | 'stop' */
export function afterAgentTurn(chat) {
  if (!chat || !chat.turn) return 'stop';
  const msgs = (chat.messages || []).filter((m) => m.turn === chat.turn.id);
  if (msgs.some((m) => (m.role === 'system' && m.key === 'chat.stopped') || m.role === 'error' || (m.role === 'limit' && m.status === 'rejected'))) return 'stop';
  if (turnEndedClean(chat)) return 'build';
  // A side command was refused but the files were changed anyway: the build tells whether that was enough. A refused edit has to be approved first.
  const changed = msgs.some((m) => m.role === 'tool' && m.change && m.status !== 'blocked');
  const editBlocked = msgs.some((m) => m.role === 'tool' && m.status === 'blocked' && (m.kind === 'edit' || m.kind === 'write'));
  return changed && !editBlocked ? 'build' : 'wait';
}

export function mountEmbeddedTab(panel, { store, api, actions }) {
  const data = new Map(); // projectId -> { info, loading, error, ports, portsLoading, boards, log, serial, monitor, build }
  const prefs = (pid) => { try { return JSON.parse(readStore('flowstate.embedded.' + pid, '{}')) || {}; } catch { return {}; } };
  const setPref = (pid, patch) => writeStore('flowstate.embedded.' + pid, JSON.stringify({ ...prefs(pid), ...patch }));
  let fix = null; // { projectId, targetId, left, waiting:'agent'|'build' }
  panel.classList.add('emb');
  const main = h('div', { class: 'emb__main' });
  const logEl = h('pre', { class: 'emb__log mono', attrs: { tabindex: '0', role: 'log', 'aria-live': 'off' } });
  const logBox = h('details', { class: 'emb__box', open: true }, h('summary'), logEl);
  const serialEl = h('pre', { class: 'emb__log mono', attrs: { tabindex: '0', role: 'log', 'aria-live': 'off' } });
  const serialBar = h('div', { class: 'emb__row' });
  const serialIn = h('input', { class: 'input input--sm mono', type: 'text', spellcheck: false, attrs: { maxlength: '2000' } });
  const serialBox = h('details', { class: 'emb__box' }, h('summary'), serialBar, serialEl, serialIn);
  const live = h('div', { class: 'sr-only', attrs: { role: 'status', 'aria-live': 'polite' } });
  panel.append(main, logBox, serialBox, live);

  const cur = () => activeProject(store.get());
  const of = (pid) => { if (!data.has(pid)) data.set(pid, { info: null, loading: false, error: '', ports: [], portsLoading: false, boards: null, log: [], serial: '', monitor: null, build: null }); return data.get(pid); };
  const targetOf = (pid) => { const d = of(pid); const list = (d.info && d.info.targets) || []; return list.find((x) => x.id === prefs(pid).target) || list[0] || null; };
  const portOf = (pid, tg) => { const v = prefs(pid).port; return v || (tg && tg.port) || (of(pid).ports[0] && of(pid).ports[0].port) || ''; };
  const agentBusy = (pid) => { const c = store.get().chats[pid]; return !!(c && c.running); };

  async function load(pid, force) {
    const d = of(pid);
    if (d.loading || (d.info && !force)) return;
    d.loading = true; d.error = '';
    paint();
    try {
      d.info = await api.embedded.info(pid);
      d.build = d.info.build; d.log = d.info.log.slice(); d.monitor = d.info.monitor && { port: d.info.monitor.port, baud: d.info.monitor.baud };
      if (d.info.monitor) d.serial = d.info.monitor.buffer;
    } catch (e) { d.error = (e && e.message) || 'error'; }
    d.loading = false;
    paint(); paintLog(); paintSerial();
    if (d.info && d.info.targets.length) loadPorts(pid);
  }
  async function loadPorts(pid) {
    const d = of(pid);
    if (d.portsLoading) return;
    d.portsLoading = true; paint();
    try { d.ports = await api.embedded.ports(pid); } catch { d.ports = []; }
    d.portsLoading = false; paint(); paintSerial();
  }
  async function loadBoards(pid) {
    const d = of(pid);
    if (d.boards) return;
    d.boards = [];
    try { d.boards = await api.embedded.boards(pid); } catch { /* none */ }
    paint();
  }

  async function start(pid, action, targetId) {
    const tg = targetId ? (of(pid).info?.targets || []).find((x) => x.id === targetId) : targetOf(pid);
    if (!tg) return false;
    const fqbn = tg.kind === 'ino' ? (prefs(pid).fqbn || tg.fqbn || null) : null;
    const port = action === 'upload' ? portOf(pid, tg) || null : null;
    let r;
    try { r = await api.embedded.start(pid, { action, targetId: tg.id, ...(port ? { port } : {}), ...(fqbn ? { fqbn } : {}) }); } catch (e) { r = { ok: false, error: 'failed', message: e && e.message }; }
    if (!r.ok) { toast(t('embedded.err.' + r.error, { error: r.message || '' }), 'error'); return false; }
    return true;
  }

  function ask(kind) {
    const p = cur();
    if (!p) return;
    const d = of(p.id);
    const tg = (d.info.targets || []).find((x) => d.build && x.id === d.build.targetId) || targetOf(p.id);
    if (!tg || agentBusy(p.id)) return;
    actions.sendChecked(embeddedPrompt(kind, { target: tg, report: d.build && d.build.report, log: d.log, serial: d.serial })).then((ok) => { if (!ok && fix) stopFix(); });
  }
  function fixWithAi() {
    const p = cur();
    const d = p && of(p.id);
    if (!p || !d.build || agentBusy(p.id)) return;
    fix = prefs(p.id).retry === false ? null : { projectId: p.id, targetId: d.build.targetId, left: MAX_FIX_ROUNDS - 1, waiting: 'agent' };
    ask('fix');
    paint();
  }
  const stopFix = () => { fix = null; paint(); };

  /** The agent's turn ended: build again (only builds: an upload is always the user's click). */
  function agentDone(pid) {
    if (!fix || fix.projectId !== pid || fix.waiting !== 'agent') return;
    const next = afterAgentTurn(store.get().chats[pid]);
    if (next === 'stop') { stopFix(); return; }
    if (next === 'wait') return; // goes on after the approval
    fix.waiting = 'build';
    start(pid, 'build', fix.targetId).then((ok) => { if (!ok) stopFix(); });
  }
  function buildDone(pid, build) {
    live.textContent = t(build.ok ? 'embedded.done' : 'embedded.failed');
    if (!fix || fix.projectId !== pid || fix.waiting !== 'build') return;
    if (build.ok) { fix = null; toast(t('embedded.fixed'), 'success'); return; }
    const p = cur();
    if (build.stopped || fix.left <= 0 || !p || p.id !== pid) { if (fix.left <= 0) toast(t('embedded.gaveUp', { n: MAX_FIX_ROUNDS }), 'warn', 7000); fix = null; return; }
    fix.left--; fix.waiting = 'agent';
    ask('fix');
  }

  const btn = (label, ic, on, o = {}) => h('button', { class: 'btn btn--sm' + (o.primary ? ' btn--primary' : '') + (o.ghost ? ' btn--ghost' : ''), type: 'button', id: o.id, disabled: !!o.disabled, title: o.title || label, on: { click: on } }, icon(ic), o.iconOnly ? null : label);
  const field = (label, control) => h('label', { class: 'emb__field' }, h('span', { class: 'xs faint', text: label }), control);

  function memoryBar(label, m) {
    const v = pct(m);
    if (v == null) return null;
    const cls = v >= 95 ? 'red' : v >= 80 ? 'amber' : 'green';
    return h('div', { class: 'emb__mem' }, h('div', { class: 'row between small' }, h('span', { text: label }), h('span', { class: 'mono', text: `${v}% (${(m.used / 1024).toFixed(1)} / ${(m.max / 1024).toFixed(0)} KB)` })),
      h('div', { class: 'emb__bar', attrs: { role: 'meter', 'aria-label': label, 'aria-valuenow': String(v), 'aria-valuemin': '0', 'aria-valuemax': '100' } }, h('span', { class: 'emb__fill emb__fill--' + cls, style: 'width:' + Math.min(100, v) + '%' })));
  }
  const toolLine = (label, tool, link) => h('div', { class: 'emb__tool' }, icon(tool ? 'check' : 'x', tool ? 'emb__ok' : 'faint'), h('span', { text: label + (tool && tool.version ? ' ' + tool.version : '') }),
    tool ? h('span', { class: 'mono xs faint truncate', text: tool.path, title: tool.path }) : h('a', { class: 'small', href: link, target: '_blank', rel: 'noreferrer', text: t('embedded.install') }));
  const cmdBox = (label, text) => (text ? h('details', { class: 'emb__cmd' }, h('summary', { class: 'small', text: label }), h('pre', { class: 'mono xs', text })) : null);

  function paint() {
    const p = cur();
    const show = !!(p && of(p.id).info && of(p.id).info.targets.length);
    logBox.hidden = !show; serialBox.hidden = !show;
    if (!p) { main.replaceChildren(h('div', { class: 'empty-state' }, h('div', { class: 'empty-state__title', text: t('files.noProject') }))); return; }
    const d = of(p.id);
    if (!d.info) { main.replaceChildren(h('div', { class: 'row muted' }, d.error ? null : h('span', { class: 'spinner' }), d.error || t('embedded.looking'))); return; }
    const { tools, targets } = d.info;
    const head = h('div', { class: 'row between' }, h('strong', { text: t('artifacts.embedded') }), btn(t('artifacts.refresh'), 'refresh', () => load(p.id, true), { ghost: true, disabled: d.loading }));
    const toolBox = h('div', { class: 'emb__tools' }, toolLine('PlatformIO', tools.platformio, LINKS.platformio), toolLine('Arduino CLI', tools.arduino, LINKS.arduino),
      tools.arduinoIde1 && !tools.arduino ? h('div', { class: 'xs faint', text: t('embedded.ide1') }) : null);
    if (!targets.length) {
      const free = !agentBusy(p.id);
      main.replaceChildren(head, toolBox, h('div', { class: 'empty-state' }, icon('cpu'), h('div', { class: 'empty-state__title', text: t('embedded.none') }), h('div', { class: 'muted small', text: t('embedded.noneHint') }),
        btn(t('embedded.create'), 'sparkles', () => actions.editMessage(t('embedded.createPrompt')), { disabled: !free })));
      return;
    }
    const tg = targetOf(p.id);
    const b = d.build;
    const r = b && b.report;
    const running = !!(b && b.running);
    const pf = prefs(p.id);
    const busy = agentBusy(p.id);

    const sel = h('select', { class: 'select select--sm', id: 'emb-target', disabled: running }, ...targets.map((x) => h('option', { value: x.id, text: (x.env || x.dir.split('/').pop() || p.name) + (x.board ? ' - ' + x.board : '') + (x.dir ? '  (' + x.dir + ')' : '') })));
    sel.value = tg.id;
    sel.addEventListener('change', () => { setPref(p.id, { target: sel.value, port: '' }); paint(); paintSerial(); });
    const ports = [...d.ports];
    const chosen = portOf(p.id, tg);
    if (chosen && !ports.some((x) => x.port === chosen)) ports.unshift({ port: chosen, name: d.portsLoading ? '' : t('embedded.notConnected') });
    const portSel = h('select', { class: 'select select--sm', id: 'emb-port', disabled: running || !ports.length }, ...(ports.length ? ports.map((x) => h('option', { value: x.port, text: x.port + (x.name ? ' - ' + x.name : '') })) : [h('option', { value: '', text: d.portsLoading ? t('common.loading') : t('embedded.noPorts') })]));
    portSel.value = chosen;
    portSel.addEventListener('change', () => { setPref(p.id, { port: portSel.value }); paintSerial(); });
    let boardField = null;
    if (tg.kind === 'ino') {
      const inp = h('input', { class: 'input input--sm mono', id: 'emb-board', type: 'text', value: pf.fqbn || tg.fqbn || '', placeholder: 'arduino:avr:uno', spellcheck: false, attrs: { list: 'emb-boards' } });
      inp.addEventListener('focus', () => loadBoards(p.id), { once: true });
      inp.addEventListener('change', () => setPref(p.id, { fqbn: inp.value.trim() }));
      boardField = field(t('embedded.board'), h('span', null, inp, h('datalist', { id: 'emb-boards' }, ...(d.boards || []).map((x) => h('option', { value: x.fqbn, text: x.name })))));
    }
    const hasTool = tg.kind === 'pio' ? tools.platformio : tools.arduino;
    const controls = h('div', { class: 'emb__row' },
      running ? btn(t('embedded.stop'), 'stop', () => { fix = null; api.embedded.stop(p.id); }, { id: 'emb-stop' }) : btn(t('embedded.build'), 'check', () => { fix = null; start(p.id, 'build'); }, { primary: true, disabled: !hasTool, id: 'emb-build' }),
      btn(t('embedded.upload'), 'upload', () => { fix = null; start(p.id, 'upload'); }, { disabled: running || !hasTool, id: 'emb-upload', title: t('embedded.uploadTitle') }),
      btn(t('embedded.clean'), 'trash', () => start(p.id, 'clean'), { ghost: true, disabled: running || !hasTool }));

    const stages = b && b.action !== 'clean' ? h('ol', { class: 'emb__stages', attrs: { 'aria-label': t('embedded.stages') } }, ...STAGES.filter((s) => s !== 'upload' || b.action === 'upload').map((s) => h('li', { class: 'emb__stage is-' + r.stages[s] },
      r.stages[s] === 'running' ? h('span', { class: 'spinner' }) : icon(r.stages[s] === 'done' ? 'check' : r.stages[s] === 'error' ? 'x' : 'minus'), h('span', { text: t('embedded.stage.' + s) }), h('span', { class: 'sr-only', text: t('embedded.state.' + r.stages[s]) }),
      s === 'compile' && r.compiled ? h('span', { class: 'xs faint', text: String(r.compiled) }) : null))) : null;
    const result = b && !running ? h('div', { class: 'emb__result ' + (b.ok ? 'is-ok' : 'is-bad'), text: b.stopped ? t('embedded.stopped') : t(b.ok ? 'embedded.done' : 'embedded.failed') + ' (' + Math.round((b.ms || 0) / 1000) + ' s)' }) : null;

    const fixing = fix && fix.projectId === p.id;
    const failed = b && !running && !b.ok && !b.stopped;
    const retry = h('input', { type: 'checkbox', id: 'emb-retry', checked: pf.retry !== false });
    retry.addEventListener('change', () => setPref(p.id, { retry: retry.checked }));
    const ai = b && !running && b.action !== 'clean' ? h('div', { class: 'emb__ai' },
      failed ? btn(t('embedded.ai.fix'), 'sparkles', fixWithAi, { primary: true, disabled: busy, id: 'emb-fix' }) : null,
      btn(t('embedded.ai.explain'), 'question', () => ask('explain'), { disabled: busy, id: 'emb-explain' }),
      b.ok && (r.memory.flash || r.memory.ram) ? btn(t('embedded.ai.memory'), 'layers', () => ask('memory'), { disabled: busy }) : null,
      failed ? h('label', { class: 'row small', for: 'emb-retry' }, retry, t('embedded.ai.retry', { n: MAX_FIX_ROUNDS })) : null) : null;
    const fixBar = fixing ? h('div', { class: 'emb__fixing small' }, h('span', { class: 'spinner' }), h('span', { text: t('embedded.ai.round', { n: MAX_FIX_ROUNDS - fix.left, max: MAX_FIX_ROUNDS }) }), h('button', { class: 'btn btn--ghost btn--sm', type: 'button', text: t('embedded.ai.cancel'), on: { click: stopFix } })) : null;

    const mem = r && (r.memory.flash || r.memory.ram) ? h('section', { class: 'card emb__sec' }, h('strong', { class: 'small', text: t('embedded.memory') }), memoryBar(t('embedded.flash'), r.memory.flash), memoryBar('RAM', r.memory.ram)) : null;
    const problems = r && r.diagnostics.length ? h('section', { class: 'card emb__sec' }, h('strong', { class: 'small', text: t('embedded.problems', { errors: r.errors, warnings: r.warnings }) }),
      h('ul', { class: 'emb__problems' }, ...[...r.diagnostics].sort((x, y) => (x.severity === 'error' ? 0 : 1) - (y.severity === 'error' ? 0 : 1)).slice(0, 30).map((x) => {
        const rel = projectRel(tg.dir, x.file);
        const where = x.file ? x.file + (x.line ? ':' + x.line : '') : t('embedded.stage.link');
        return h('li', { class: 'is-' + x.severity }, rel ? h('button', { class: 'link-btn mono xs', type: 'button', text: where, on: { click: () => actions.openFile(rel) } }) : h('span', { class: 'mono xs faint', text: where }), h('span', { class: 'small', text: x.message }));
      }))) : null;
    const chain = r && (r.compiler || r.linker) ? h('section', { class: 'card emb__sec' }, h('strong', { class: 'small', text: t('embedded.toolchain') }),
      r.compiler ? h('div', { class: 'emb__kv' }, h('span', { class: 'faint small', text: t('embedded.compiler') }), h('span', { class: 'mono small', title: r.compiler.path, text: r.compiler.name + (r.compiler.version ? ' ' + r.compiler.version : '') })) : null,
      r.linker ? h('div', { class: 'emb__kv' }, h('span', { class: 'faint small', text: t('embedded.linker') }), h('span', { class: 'mono small', title: r.linker.path, text: r.linker.name })) : null,
      r.linker ? h('div', { class: 'emb__kv' }, h('span', { class: 'faint small', text: t('embedded.scripts') }), h('span', { class: 'mono xs', text: r.linker.scripts.join(', ') || '-' })) : null,
      r.linker ? h('div', { class: 'emb__kv' }, h('span', { class: 'faint small', text: t('embedded.libs') }), h('span', { class: 'small', title: r.linker.libs.join(', '), text: String(r.linker.libs.length) + (r.linker.gcSections ? ' - ' + t('embedded.gc') : '') })) : null,
      cmdBox(t('embedded.compileCmd'), r.compileCommand), cmdBox(t('embedded.linkCmd'), r.linkCommand)) : null;

    const focus = document.activeElement && main.contains(document.activeElement) ? document.activeElement.id : '';
    main.replaceChildren(...[head, h('div', { class: 'emb__fields' }, field(t('embedded.target'), sel), boardField, field(t('embedded.port'), h('span', { class: 'emb__port' }, portSel, btn(t('embedded.findPorts'), 'refresh', () => loadPorts(p.id), { ghost: true, iconOnly: true, disabled: d.portsLoading })))),
      hasTool ? null : toolBox, controls, stages, result, fixBar, ai, problems, mem, chain, hasTool ? toolBox : null].filter(Boolean));
    if (focus) { const el = document.getElementById(focus); if (el) el.focus({ preventScroll: true }); }
  }

  function paintLog() {
    const p = cur();
    logBox.firstChild.textContent = t('embedded.output');
    logEl.setAttribute('aria-label', t('embedded.output'));
    const atEnd = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    logEl.textContent = p && of(p.id).log.length ? of(p.id).log.join('\n') : t('embedded.noOutput');
    if (atEnd) logEl.scrollTop = logEl.scrollHeight;
  }
  function paintSerial() {
    const p = cur();
    serialBox.firstChild.textContent = t('embedded.serial');
    if (!p || !of(p.id).info) return;
    const d = of(p.id);
    const tg = targetOf(p.id);
    const port = d.monitor ? d.monitor.port : portOf(p.id, tg);
    const baud = d.monitor ? d.monitor.baud : Number(prefs(p.id).baud) || (tg && tg.monitorSpeed) || 115200;
    const bauds = [...new Set([...BAUDS, baud])].sort((a, c) => a - c);
    const sel = h('select', { class: 'select select--sm', disabled: !!d.monitor, attrs: { 'aria-label': t('embedded.baud') } }, ...bauds.map((x) => h('option', { value: String(x), text: x + ' baud' })));
    sel.value = String(baud);
    sel.addEventListener('change', () => setPref(p.id, { baud: Number(sel.value) }));
    const toggle = d.monitor ? btn(t('embedded.monitorStop'), 'stop', () => api.embedded.monitorStop(p.id))
      : btn(t('embedded.monitorStart'), 'play', async () => {
        d.serial = '';
        const r = await api.embedded.monitorStart(p.id, { targetId: tg.id, port, baud: Number(sel.value) }).catch((e) => ({ ok: false, error: 'failed', message: e && e.message }));
        if (!r.ok) toast(t('embedded.err.' + r.error, { error: r.message || '' }), 'error');
        paintSerial();
      }, { disabled: !port || !tg });
    serialBar.replaceChildren(toggle, sel, h('span', { class: 'mono xs faint', text: port || t('embedded.noPorts') }), d.serial ? btn(t('embedded.ai.serial'), 'sparkles', () => ask('serial'), { disabled: agentBusy(p.id) }) : '');
    serialEl.setAttribute('aria-label', t('embedded.serial'));
    serialEl.textContent = d.serial || t('embedded.noSerial');
    serialEl.scrollTop = serialEl.scrollHeight;
    serialIn.hidden = !d.monitor;
    serialIn.placeholder = t('embedded.serialSend');
    serialIn.setAttribute('aria-label', t('embedded.serialSend'));
  }
  serialIn.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    const p = cur();
    if (p && serialIn.value) { api.embedded.monitorInput(p.id, serialIn.value); serialIn.value = ''; }
  });

  if (api.onEmbedded) api.onEmbedded((ev) => {
    if (!ev || !ev.projectId) return;
    const d = of(ev.projectId);
    const mine = (cur() || {}).id === ev.projectId && !panel.hidden;
    if (ev.build) d.build = ev.build;
    if (ev.kind === 'state' && ev.build.running) { d.log = []; if (mine) paintLog(); }
    if (ev.kind === 'log') { d.log.push(...ev.lines); if (d.log.length > MAX_LINES) d.log.splice(0, d.log.length - MAX_LINES); if (mine) paintLog(); }
    if (ev.kind === 'serial') {
      const had = !!d.serial;
      d.serial = (d.serial + ev.text).slice(-MAX_SERIAL);
      if (mine) { if (!had) paintSerial(); else { serialEl.textContent = d.serial; serialEl.scrollTop = serialEl.scrollHeight; } }
    }
    if (ev.kind === 'monitor') { d.monitor = ev.monitor; if (mine) paintSerial(); }
    if (ev.kind === 'done') buildDone(ev.projectId, ev.build);
    if (mine && ev.build) paint();
  });
  store.subscribe((s, prev) => {
    if (s.settings.embedded !== true) { fix = null; data.clear(); return; }
    if (s.chats === prev.chats) return;
    for (const id of Object.keys(s.chats)) {
      const was = !!(prev.chats[id] && prev.chats[id].running);
      if (was === !!s.chats[id].running) continue;
      if (was) agentDone(id);
      if ((cur() || {}).id === id && !panel.hidden) {
        if (was && of(id).info) load(id, true); else { paint(); paintSerial(); } // the agent may have created or changed the firmware project
      }
    }
  });

  return {
    render() { const p = cur(); paint(); paintLog(); paintSerial(); if (p) load(p.id); },
    update() { if (!panel.hidden) { paint(); paintLog(); paintSerial(); } },
    /** From the command palette. */
    async run(action) { const p = cur(); if (!p) return; await load(p.id); if (targetOf(p.id)) { fix = null; start(p.id, action); } },
  };
}

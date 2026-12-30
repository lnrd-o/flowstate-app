// Command palette (Ctrl+Shift+P, as in Cursor / VS Code / Antigravity / Lite XL): every menu action plus projects, conversations, agents and modes.
import { h, icon } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { activeProject } from '../lib/store.js';
import { flattenMenu } from '../../shared/menu.js';
import { enabledAgents, visibleAgents } from '../../shared/sources.js';
import { acceleratorLabel, accelKeys } from '../lib/menu-state.js';
import { filterItems } from '../lib/quick-match.js';

const MODES = ['default', 'acceptEdits', 'plan', 'auto'];
let current = null;

/** Everything the palette can run now: [{ group, label, accel, icon, run }]. */
export function paletteItems({ store, actions }) {
  const s = store.get();
  const p = activeProject(s);
  const platform = s.win && s.win.platform;
  const running = !!(p && s.chats[p.id] && s.chats[p.id].running);
  const out = [];
  if (p && !running) {
    for (const a of visibleAgents(p, s.health)) if (a !== p.agent && enabledAgents(s.settings).includes(a)) out.push({ group: 'agent', icon: 'sparkles', label: t('palette.useAgent', { agent: t('agent.' + a) }), run: () => actions.switchTo({ agent: a }) });
    for (const m of MODES) if (m !== p.mode) out.push({ group: 'mode', icon: 'shield', label: t('palette.mode', { mode: t('mode.' + m) }), run: () => actions.setMode(p.id, m) });
    out.push({ group: 'chat', icon: 'plus', label: t('threads.new'), run: () => actions.createThread(p.id) });
    const info = s.threads && s.threads[p.id];
    for (const x of (info && info.threads) || []) if (x.id !== info.active) out.push({ group: 'chat', icon: 'message', label: x.main ? t('threads.main') : x.title, run: () => actions.switchThread(p.id, x.id) });
  }
  if (p && s.settings.embedded === true) for (const [a, key] of [[null, 'open'], ['build', 'build'], ['upload', 'upload']]) out.push({ group: 'command', icon: 'cpu', label: t('embedded.palette.' + key), run: () => actions.openEmbedded(a) });
  for (const it of flattenMenu()) {
    if (it.dynamic || it.devOnly || it.id === 'view.palette' || /^edit\.(undo|redo|cut|copy|paste|selectAll)$/.test(it.id)) continue;
    const theme = it.id.startsWith('view.theme.');
    out.push({ group: theme ? 'theme' : 'command', icon: theme ? 'grid' : 'terminal', label: (theme ? t('menu.theme') + ': ' : '') + t(it.label), accel: acceleratorLabel(it.accelerator, platform), run: () => actions.menuDispatch(it) });
  }
  for (const x of s.projects) if (!p || x.id !== p.id) out.push({ group: 'project', icon: 'folder', label: x.name, run: () => actions.selectProject(x.id) });
  return out;
}

export function openPalette(deps) {
  if (current) { current(); return; }
  const opener = document.activeElement;
  const all = paletteItems(deps);
  let shown = [];
  let index = 0;
  const list = h('div', { class: 'palette__list', id: 'palette-list', attrs: { role: 'listbox', 'aria-label': t('menu.palette') } });
  const input = h('input', { class: 'palette__input', type: 'text', placeholder: t('palette.hint'), spellcheck: false, attrs: { role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'palette-list', 'aria-label': t('palette.hint') } });
  const el = h('div', { class: 'palette', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('menu.palette') } }, h('div', { class: 'palette__box' }, input, list));

  function close(restore = true) {
    if (!current) return;
    current = null;
    el.remove();
    if (restore && opener && document.contains(opener)) opener.focus();
  }
  function run(it) { close(); it.run(); }
  function mark() {
    [...list.querySelectorAll('.palette__item')].forEach((n, i) => { n.classList.toggle('is-active', i === index); n.setAttribute('aria-selected', String(i === index)); if (i === index) n.scrollIntoView({ block: 'nearest' }); });
    if (shown.length) input.setAttribute('aria-activedescendant', 'palette-' + index); else input.removeAttribute('aria-activedescendant');
  }
  function paint() {
    shown = filterItems(all, input.value, (x) => x.label + ' ' + t('palette.group.' + x.group));
    index = 0;
    list.replaceChildren(...(shown.length ? shown.map((it, i) => h('div', { class: 'palette__item', id: 'palette-' + i, attrs: { role: 'option' }, on: { mousedown: (e) => { e.preventDefault(); run(it); }, mousemove: () => { if (index !== i) { index = i; mark(); } } } },
      icon(it.icon), h('span', { class: 'palette__label truncate', text: it.label }), h('span', { class: 'palette__group xs faint', text: t('palette.group.' + it.group) }),
      it.accel ? h('span', { class: 'palette__keys' }, ...accelKeys(it.accel).map((k) => h('kbd', { text: k }))) : null)) : [h('div', { class: 'palette__none muted small', text: t('palette.none') })]));
    mark();
  }
  input.addEventListener('input', paint);
  input.addEventListener('blur', () => close(false));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } else if (e.key === 'Tab') e.preventDefault();
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && shown.length) { e.preventDefault(); index = (index + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length; mark(); } else if (e.key === 'Enter' && shown[index]) { e.preventDefault(); run(shown[index]); }
  });
  current = close;
  document.body.appendChild(el);
  paint();
  input.focus();
}

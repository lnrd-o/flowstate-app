// Status bar (developer mode): branch and pending changes on the left; agent state, model, permission mode and the palette on the right.
import { h, icon } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { activeProject, isDev } from '../lib/store.js';
import { currentModelLabel } from '../lib/models.js';
import { pendingQuestion } from '../lib/events.js';
import { acceleratorLabel } from '../lib/menu-state.js';
import { agentIcon } from './agent-icon.js';

export function mountStatusbar(host, { store, actions }) {
  let sig = '';
  const item = (label, title, onClick, ...kids) => h('button', { class: 'statusbar__item', type: 'button', title, attrs: { 'aria-label': title }, on: { click: onClick } }, ...kids, label ? h('span', { class: 'truncate', text: label }) : null);
  function render() {
    const s = store.get();
    const p = activeProject(s);
    const show = isDev(s) && !!p && s.view === 'project';
    const git = p && s.git[p.id];
    const chat = p && s.chats[p.id];
    const state = !chat ? 'idle' : pendingQuestion(chat) ? 'question' : chat.running ? 'running' : 'idle';
    const queued = (p && s.queue && s.queue[p.id] && s.queue[p.id].length) || 0;
    const model = p ? currentModelLabel(s.models[p.agent], p, true, t('model.defaultName')) : '';
    const next = JSON.stringify([show, p && [p.id, p.agent, p.mode], git, state, queued, model, t('statusbar.palette')]);
    if (next === sig) return;
    sig = next;
    host.hidden = !show;
    if (!show) { host.replaceChildren(); return; }
    const changes = git && git.isRepo ? (git.dirty ? t('statusbar.changes', { n: git.dirty }) : t('statusbar.clean')) : '';
    const keys = acceleratorLabel('CmdOrCtrl+Shift+P', s.win && s.win.platform);
    host.replaceChildren(...[
      git && git.isRepo ? item((git.branch || '-') + ' \u00b7 ' + changes, t('statusbar.git'), () => store.set({ artifactsTab: 'versions', artifactsCollapsed: false }), icon('git')) : null,
      h('span', { class: 'statusbar__state statusbar__state--' + state }, h('span', { class: 'statusbar__dot' }), t('statusbar.' + state)),
      queued ? h('span', { class: 'faint', text: t('statusbar.queued', { n: queued }) }) : null,
      h('span', { class: 'grow' }),
      item(t('agent.' + p.agent) + ' \u00b7 ' + model, t('menu.switchModel'), () => actions.openModelPicker(), agentIcon(p.agent, { size: 12 })),
      h('span', { class: 'faint', text: t('mode.' + p.mode) }),
      item(keys, t('menu.palette'), () => actions.openPalette(), icon('terminal'))].filter(Boolean));
  }
  host.setAttribute('aria-label', t('statusbar.label'));
  store.subscribe(render);
  render();
  return { update() { sig = ''; host.setAttribute('aria-label', t('statusbar.label')); render(); } };
}

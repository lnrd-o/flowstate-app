// Composer toolbar: model picker (search over every enabled agent's models, recent ones first) and effort select.
// Developer mode: model names with their ids and all five effort levels. Simple mode: friendly names only, "Speed vs quality" Fast / Balanced / Thorough.
import { h, icon, nextId } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { activeProject, isDev } from '../lib/store.js';
import { enabledAgents, filterModelsBySource, visibleAgents } from '../../shared/sources.js';
import { filterItems, MAX_RECENT } from '../lib/quick-match.js';
import { agentIcon } from './agent-icon.js';
import { groupLabel } from './queue-resend.js';
import { modelNeedsAccept } from '../lib/policy.js';
import { currentModelLabel, displayEffort, effortValues, groupModelOptions, modelOptions, modelToStore, modelsNeedSignIn } from '../lib/models.js';

export function mountModelPicker({ store, actions }) {
  const panelId = nextId('mp-panel');
  const label = h('span', { class: 'mp__label truncate' });
  const btn = h('button', { class: 'btn btn--sm mp__btn', type: 'button', attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': panelId } },
    icon('sparkles'), label, icon('chevron', 'mp__chev'));
  const panel = h('div', { class: 'menu mp__panel', id: panelId, hidden: true, attrs: { role: 'menu' } });
  const title = h('span', { class: 'mp__title' });
  const head = h('div', { class: 'mp__head' });
  const listEl = h('div');
  const effort = h('select', { class: 'select select--sm mp__effort', id: 'composer-effort', style: 'width:auto' });
  const el = h('div', { class: 'mp' }, btn, panel);
  let open = false;
  let items = [];

  let index = -1; // keyboard position while the focus stays in the search box
  const search = h('input', { class: 'input input--sm mp__search', type: 'text', spellcheck: false });

  panel.append(h('div', { class: 'mp__top' }, head, search), listEl);

  /** Agents whose models are offered: this project's first, then the other enabled ones. */
  function agentsOf(s, p) {
    const on = enabledAgents(s.settings);
    return [p.agent, ...visibleAgents(p, s.health).filter((x) => x !== p.agent && on.includes(x))];
  }

  function setOpen(v, restore = true) {
    if (open === v) return;
    open = v;
    panel.hidden = !v;
    btn.setAttribute('aria-expanded', String(v));
    if (v) {
      const s = store.get();
      const p = activeProject(s);
      search.value = '';
      index = -1;
      if (p) for (const ag of agentsOf(s, p)) actions.loadModels(ag, { force: ag === p.agent && !!(s.models[ag] && s.models[ag].error) });
      paintPanel();
      search.focus();
      const cur = items.find((x) => x.getAttribute('aria-checked') === 'true');
      if (cur) cur.scrollIntoView({ block: 'nearest' });
      document.addEventListener('pointerdown', onDoc, true);
    } else {
      document.removeEventListener('pointerdown', onDoc, true);
      if (restore) btn.focus();
    }
  }
  const onDoc = (e) => { if (!el.contains(e.target)) setOpen(false, false); };
  const mark = () => items.forEach((x, i) => { x.classList.toggle('is-active', i === index); if (i === index) x.scrollIntoView({ block: 'nearest' }); });

  btn.addEventListener('click', () => setOpen(!open));
  btn.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); } });
  search.addEventListener('input', () => { index = search.value.trim() ? 0 : -1; paintPanel(); mark(); });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); }
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length) {
      e.preventDefault();
      const n = items.length;
      let i = index;
      for (let k = 0; k < n; k++) { i = i < 0 && e.key === 'ArrowUp' ? n - 1 : (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; if (!items[i].disabled) break; }
      index = i; mark(); search.focus();
    } else if (e.key === 'Enter' && e.target === search) { e.preventDefault(); if (items[index]) items[index].click(); }
  });
  panel.addEventListener('focusout', (e) => { if (open && e.relatedTarget && !el.contains(e.relatedTarget)) setOpen(false, false); });

  effort.addEventListener('change', () => {
    const p = activeProject(store.get());
    if (p) actions.updateProject(p.id, { effort: effort.value });
  });

  const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));

  function paintPanel() {
    const s = store.get();
    const p = activeProject(s);
    if (!p) return;
    const dev = isDev(s);
    const query = search.value.trim();
    items = [];
    // Estimated usage per model: FlowState's own records of finished turns on this PC (tokens, turns, cost when reported).
    const weekUse = (s.usage && s.usage.models && s.usage.models.week) || {};
    const todayUse = (s.usage && s.usage.models && s.usage.models.today) || {};
    const useLine = (agent, stored) => {
      const key = agent + '|' + (stored || 'default');
      const w = weekUse[key];
      if (!w || !w.turns) return null;
      const d = todayUse[key];
      const parts = [t('model.use.week', { tokens: fmt((w.inputTokens || 0) + (w.outputTokens || 0)), turns: w.turns })];
      if (d && d.turns) parts.push(t('model.use.today', { tokens: fmt((d.inputTokens || 0) + (d.outputTokens || 0)) }));
      if (w.costUsd) parts.push('USD ' + w.costUsd.toFixed(2));
      return h('span', { class: 'mp__item-use xs faint truncate', text: parts.join(' - ') });
    };
    const row = (agent, o, stored, withAgent) => {
      const b = h('button', {
        class: 'menu__item mp__item' + (o.current ? ' is-current' : ''), type: 'button', disabled: o.disabled, attrs: { role: 'menuitemradio', 'aria-checked': String(o.current), tabindex: '-1' },
        on: { click: () => { setOpen(false); actions.switchTo({ agent, model: stored }); } },
      },
      h('span', { class: 'menu__check', attrs: { 'aria-hidden': 'true' }, text: o.current ? '\u2713' : '' }),
      withAgent ? agentIcon(agent, { size: 14 }) : null,
      h('span', { class: 'mp__item-main' },
        h('span', { class: 'mp__item-name truncate', text: o.label }),
        o.sub && o.sub !== o.label ? h('span', { class: 'mp__item-id mono truncate', text: o.sub }) : null,
        o.needsKey ? h('span', { class: 'mp__item-need truncate', text: t('model.addKey') }) : null,
        modelNeedsAccept(stored, s.settings) ? h('span', { class: 'mp__item-need truncate', text: t('accept.model.badge') }) : null,
        o.description ? h('span', { class: 'mp__item-desc truncate', text: o.description }) : null,
        useLine(agent, stored)),
      o.isDefault ? h('span', { class: 'badge badge--muted mp__badge', text: t('model.recommended') }) : null);
      items.push(b);
      return b;
    };
    const agents = agentsOf(s, p);
    const optionsFor = (agent) => {
      const opts = filterModelsBySource(modelOptions(s.models[agent], agent === p.agent ? p : { model: (p.agentModels || {})[agent] || null }, dev), s.settings);
      return agent === p.agent ? opts : opts.map((o) => ({ ...o, current: false }));
    };
    const body = [];
    if (!query) {
      const recent = [];
      for (const r of actions.recentModels ? actions.recentModels() : []) {
        if (!agents.includes(r.agent) || (r.agent === p.agent && (r.model || null) === (p.model || null)) || recent.length >= MAX_RECENT) continue;
        const o = optionsFor(r.agent).find((x) => (modelToStore(x.id, s.models[r.agent]) || null) === (r.model || null));
        if (o && !o.disabled) recent.push(row(r.agent, { ...o, current: false, isDefault: false, description: '' }, r.model || null, true));
      }
      if (recent.length) body.push(h('div', { class: 'mp__group', attrs: { role: 'presentation' }, text: t('model.recent') }), ...recent);
    }
    for (const agent of agents) {
      const list = s.models[agent];
      const loading = !!s.modelsLoading[agent];
      const rows = [];
      if (loading) rows.push(h('div', { class: 'mp__state muted', attrs: { role: 'status' } }, h('span', { class: 'spinner' }), t('model.loading')));
      else if (list && list.error) {
        const need = modelsNeedSignIn(list);
        rows.push(h('div', { class: 'mp__state mp__state--error', attrs: { role: 'status' } },
          h('span', { text: need ? t('model.notSignedIn', { agent: t('agent.' + agent) }) : t('model.error', { error: list.error }) }),
          need ? h('button', { class: 'btn btn--sm btn--primary', type: 'button', text: t('model.signIn'), on: { click: () => { setOpen(false); actions.openLogin(agent); } } }) : null));
      }
      const all = optionsFor(agent);
      const opts = query ? filterItems(all, query, (o) => [o.label, o.id, t('agent.' + agent), o.group].join(' ')) : all;
      if (query && !opts.length) continue;
      if (!opts.length && !loading && !(list && list.error)) rows.push(h('div', { class: 'mp__state muted', text: t('model.none') }));
      const groups = groupModelOptions(opts);
      const creds = list && Array.isArray(list.credentials) ? list.credentials : null;
      for (const g of groups) {
        if (g.group && (groups.length > 1 || g.kind === 'opencode')) rows.push(h('div', { class: 'mp__group', attrs: { role: 'presentation' }, text: groupLabel(g.group, creds) }));
        for (const o of g.options) rows.push(row(agent, o, modelToStore(o.id, list), false));
      }
      const signed = s.signedIn && s.signedIn[agent] === false;
      body.push(h('div', { class: 'mp__agent', attrs: { role: 'presentation' } }, agentIcon(agent, { size: 14 }), h('span', { text: t('agent.' + agent) }),
        h('span', { class: 'mp__agent-note xs faint', text: agent === p.agent ? t('model.inUse') : signed ? t('model.signInNeeded') : '' })), ...rows);
    }
    if (query && !items.length) body.push(h('div', { class: 'mp__state muted', text: t('model.noMatch', { query }) }));
    const loadingAny = agents.some((x) => s.modelsLoading[x]);
    const refresh = h('button', {
      class: 'btn btn--ghost btn--icon btn--sm', type: 'button', disabled: loadingAny,
      attrs: { 'aria-label': t('model.refresh'), title: t('model.refresh') }, on: { click: () => { for (const x of agents) actions.loadModels(x, { force: true }); } },
    }, icon('refresh'));
    title.textContent = t('model.pick');
    search.placeholder = t('model.search');
    search.setAttribute('aria-label', t('model.search'));
    head.replaceChildren(title, h('span', { class: 'grow' }), refresh);
    panel.setAttribute('aria-label', t('model.label'));
    const chat = s.chats[p.id];
    if (agents.length > 1 && chat && chat.messages.length) body.push(h('div', { class: 'mp__foot xs faint', text: t('model.handoff') }));
    if (Object.keys(weekUse).length) body.push(h('div', { class: 'mp__use-note xs faint', text: t('model.use.note') }));
    const top = panel.scrollTop;
    listEl.replaceChildren(...body); // the search box stays in place, so it keeps the focus and the text while lists load
    panel.scrollTop = top;
    if (index >= items.length) index = items.length - 1;
    mark();
  }

  function render() {
    const s = store.get();
    const p = activeProject(s);
    const dev = isDev(s);
    const running = !!(p && s.chats[p.id] && s.chats[p.id].running);
    el.hidden = !p;
    effort.hidden = !p;
    if (!p) return;
    if (p.agent === 'opencode' || /^deepseek/i.test(p.model || '')) effort.hidden = true; // effort levels are Anthropic/AGY concepts
    const list = s.models[p.agent];
    const name = currentModelLabel(list, p, dev, t('model.defaultName'));
    label.textContent = name;
    btn.setAttribute('aria-label', t('model.button', { name }));
    btn.title = t('model.button', { name });
    btn.disabled = running;
    if (running && open) setOpen(false, false);
    const vals = effortValues(dev);
    const want = vals.join();
    if (effort.dataset.vals !== want + '|' + dev) {
      effort.dataset.vals = want + '|' + dev;
      effort.replaceChildren(...vals.map((v) => h('option', { value: v, text: dev ? t('model.effortName.' + v) : t('model.speedName.' + v) })));
    } else {
      [...effort.options].forEach((o) => { o.textContent = dev ? t('model.effortName.' + o.value) : t('model.speedName.' + o.value); });
    }
    effort.value = displayEffort(p.effort, dev);
    effort.disabled = running;
    const eff = dev ? t('model.effort') : t('model.speed');
    effort.setAttribute('aria-label', eff);
    effort.title = eff;
    if (open) {
      for (const ag of agentsOf(s, p)) if (!s.models[ag]) actions.loadModels(ag); // an agent detected while the panel is open
      paintPanel();
    }
  }

  return { el, effort, render, open: () => { if (!btn.disabled) setOpen(true); }, close: () => setOpen(false, false) };
}

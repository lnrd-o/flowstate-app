// Settings dialog: language, theme, code theme (live preview), CLI paths, autoLaunch. Changes apply immediately.
import { h, icon } from '../lib/dom.js';
import { t, onChange } from '../lib/i18n.js';
import { renderMarkdown } from '../lib/markdown.js';
import { openDialog } from './modal.js';
import { statusChip } from '../lib/login-state.js';
import { isGlobalDev } from '../lib/store.js';
import { balanceText, cleanKey, deepseekError } from '../lib/deepseek.js';
import { copyText } from '../lib/clipboard.js';
import { agentIcon } from './agent-icon.js';
import { SOURCES, isSourceEnabled, canDisableSource, normalizeAgentsEnabled } from '../../shared/sources.js';
import { toast } from './modal.js';

import { THEMES, themeKey } from '../../shared/themes.js';

export const CODE_THEMES = ['vs-dark', 'github-dark', 'github-light', 'dracula', 'one-dark', 'solarized-dark', 'monokai', 'gold-dark'];

const SAMPLE = [
  '```js',
  '// sample',
  'function greet(name) {',
  '  const n = 42, s = "hi", ok = true;',
  '  return console.log(s + name);',
  '}',
  '```',
].join('\n');

export function openSettingsDialog({ store, actions, onWalkthrough }) {
  let unsub = null;
  const body = h('div', { class: 'settings-form' });
  const closeBtn = h('button', { class: 'btn btn--primary', type: 'button' });
  const dlg = openDialog({
    title: t('settings.title'), body, footer: [closeBtn], size: 'lg', isDirty: () => false, // every change applies immediately
    onClose: () => { if (unsub) unsub(); },
  });
  closeBtn.addEventListener('click', () => dlg.close('done'));

  // DeepSeek: the key is typed into a password field, sent once to main (encrypted there) and cleared; it is never displayed or kept.
  let dsKey = '';
  let dsMsg = null; // { kind:'ok'|'error', text }
  let dsBusy = false;
  let dsModelsOpen = false;

  function deepseekSection() {
    const st = store.get();
    const on = !!st.settings.deepseekEnabled;
    const ds = st.deepseek;
    const head = h('div', { class: 'field__hint', text: t('deepseek.hint') });
    if (!on) return null;

    const saveBtn = h('button', { class: 'btn btn--primary', type: 'button', text: t('deepseek.save'), disabled: dsBusy || !dsKey.trim() });
    const input = h('input', {
      class: 'input mono', id: 'set-ds-key', type: 'password', autocomplete: 'off', spellcheck: false, placeholder: t('deepseek.keyPlaceholder'), value: dsKey,
      attrs: { 'aria-describedby': 'set-ds-state', autocapitalize: 'off' },
    });
    input.addEventListener('input', () => { dsKey = input.value; saveBtn.disabled = dsBusy || !input.value.trim(); });
    const save = async () => {
      const key = cleanKey(input.value);
      if (!key) { dsMsg = { kind: 'error', text: t('deepseek.err.invalid-key') }; render(); return; }
      dsBusy = true; dsMsg = null; render();
      let r;
      try { r = await actions.saveDeepseekKey(key); } catch { r = { ok: false, error: 'generic' }; }
      dsKey = ''; // the field is cleared after saving, whatever the result
      dsBusy = false;
      if (r && r.ok) dsMsg = { kind: 'ok', text: t('deepseek.saved') };
      else { const e = deepseekError(r && r.error); dsMsg = { kind: 'error', text: t(e.key, e.vars) }; }
      render();
    };
    saveBtn.addEventListener('click', save);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
    const removeBtn = h('button', { class: 'btn', type: 'button', text: t('deepseek.remove'), disabled: dsBusy || !(ds && ds.configured), on: { click: async () => {
      dsBusy = true; render();
      try { await actions.removeDeepseekKey(); dsMsg = { kind: 'ok', text: t('deepseek.removed') }; } catch { dsMsg = { kind: 'error', text: t('deepseek.err.generic') }; }
      dsBusy = false; render();
    } } });
    const state = h('div', { class: 'settings-ds__state ' + (dsMsg ? 'is-' + dsMsg.kind : 'faint'), id: 'set-ds-state', attrs: { role: 'status' } },
      dsMsg ? dsMsg.text : (ds && ds.configured ? t('deepseek.hasKey') : t('deepseek.noKey')));

    const refresh = h('button', { class: 'btn btn--sm', type: 'button', disabled: dsBusy, on: { click: async () => { dsBusy = true; render(); await actions.refreshDeepseek(true); dsBusy = false; render(); } } }, icon('refresh'), t('deepseek.refresh'));
    let status;
    if (dsBusy && !ds) status = h('div', { class: 'row muted' }, h('span', { class: 'spinner' }), t('deepseek.loading'));
    else if (!ds || !ds.configured) status = h('div', { class: 'faint small', text: t('deepseek.noKey') });
    else if (ds.error && !ds.balance) { const e = deepseekError(ds.error); status = h('div', { class: 'field__error', attrs: { role: 'alert' }, text: t(e.key, e.vars) }); }
    else {
      const b = ds.balance;
      const models = Array.isArray(ds.models) ? ds.models : [];
      const summary = h('summary', { text: dsModelsOpen ? t('deepseek.hideModels') : t('deepseek.showModels', { n: models.length }) });
      const det = h('details', { class: 'settings-ds__models', open: dsModelsOpen }, summary,
        h('ul', { class: 'settings-ds__list' }, ...models.map((m) => h('li', { class: 'settings-ds__model' },
          h('span', { class: 'mono truncate', text: m.id }),
          h('button', { class: 'btn btn--ghost btn--sm', type: 'button', attrs: { 'aria-label': t('deepseek.copyId') + ': ' + m.id }, title: t('deepseek.copyId'), on: { click: async () => { if (await copyText(m.id)) toast(t('deepseek.copied', { id: m.id }), 'success'); } } }, icon('copy'), t('deepseek.copyId'))))));
      det.addEventListener('toggle', () => { dsModelsOpen = det.open; summary.textContent = det.open ? t('deepseek.hideModels') : t('deepseek.showModels', { n: models.length }); });
      status = h('div', { class: 'settings-ds__status' },
        h('div', { class: 'settings-ds__grid' },
          h('div', null, h('div', { class: 'xs faint', text: t('deepseek.balance') }), h('div', { class: 'strong', text: balanceText(b) })),
          h('div', null, h('div', { class: 'xs faint', text: t('deepseek.availability') }), h('span', { class: 'badge ' + (b && b.available ? 'badge--green' : 'badge--red') }, h('span', { class: 'badge__dot' }), b && b.available ? t('deepseek.yes') : t('deepseek.no'))),
          b ? h('div', null, h('div', { class: 'xs faint', text: t('deepseek.granted') + ' / ' + t('deepseek.toppedUp') }), h('div', { text: b.granted + ' / ' + b.toppedUp })) : null),
        models.length ? det : null);
    }
    return h('div', { class: 'settings-ds' }, head,
      h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'set-ds-key', text: t('deepseek.keyLabel') }),
        h('div', { class: 'row' }, input, saveBtn, removeBtn), state),
      h('div', { class: 'card settings-ds__card' }, h('div', { class: 'row between' }, h('span', { class: 'field__label', text: t('deepseek.status') }), refresh), status));
  }

  const field = (label, control, hint) => h('div', { class: 'field' },
    h('label', { class: 'field__label', for: control.id, text: label }), control,
    hint ? h('div', { class: 'field__hint', text: hint }) : null);

  function render() {
    const s = store.get().settings;
    const activeId = document.activeElement && dlg.el.contains(document.activeElement) ? document.activeElement.id : '';
    dlg.setTitle(t('settings.title'));
    closeBtn.textContent = t('common.close');

    const lang = h('select', { class: 'select', id: 'set-language' },
      h('option', { value: 'auto', text: t('settings.languageAuto') }), h('option', { value: 'en', text: t('settings.languageEn') }), h('option', { value: 'es', text: t('settings.languageEs') }));
    lang.value = s.languageAuto === false ? s.language : 'auto';
    lang.addEventListener('change', () => actions.updateSettings(lang.value === 'auto' ? { languageAuto: true } : { language: lang.value, languageAuto: false }));

    const theme = h('select', { class: 'select', id: 'set-theme' },
      ...THEMES.map((id) => h('option', { value: id, text: t('settings.' + themeKey(id)) })));
    theme.value = s.theme;
    theme.addEventListener('change', () => {
      // Pair the matching code palette: Dark Gold <-> gold-dark (only swaps the untouched defaults).
      const cur = code.value;
      if (theme.value === 'gold' && cur === 'github-dark') code.value = 'gold-dark';
      else if (theme.value !== 'gold' && cur === 'gold-dark') code.value = 'github-dark';
      if (code.value !== cur) code.dispatchEvent(new Event('change'));
      actions.updateSettings({ theme: theme.value });
    });

    const code = h('select', { class: 'select', id: 'set-code-theme' },
      ...CODE_THEMES.map((c) => h('option', { value: c, text: c })));
    code.value = s.codeTheme;
    const preview = h('div', { class: 'code-preview', dataset: { codeTheme: s.codeTheme } });
    const paint = (name) => { preview.dataset.codeTheme = name; };
    preview.append(renderMarkdown(SAMPLE, { lineNumbers: false }));
    code.addEventListener('change', () => { paint(code.value); actions.updateSettings({ codeTheme: code.value }); });

    const pathInput = (id, key) => {
      const inp = h('input', { class: 'input mono', id, type: 'text', value: s[key] || '', placeholder: 'C:\\...\\' + (key === 'claudePath' ? 'claude.exe' : key === 'opencodePath' ? 'opencode.exe' : 'agy.exe'), spellcheck: false });
      inp.addEventListener('change', () => actions.updateSettings({ [key]: inp.value.trim() || null }));
      return inp;
    };

    const devBox = h('input', { type: 'checkbox', id: 'set-devmode', checked: isGlobalDev(store.get()) });
    devBox.addEventListener('change', () => actions.updateSettings({ developerMode: devBox.checked }));
    const devRow = h('div', { class: 'field settings-dev' },
      h('label', { class: 'toggle', for: 'set-devmode' }, devBox, h('span', { class: 'toggle__track' }), h('span', { class: 'strong', text: t('devmode.title') })),
      h('div', { class: 'field__hint', text: t('devmode.hint') }));

    const emb = h('input', { type: 'checkbox', id: 'set-embedded', checked: s.embedded === true });
    emb.addEventListener('change', () => actions.updateSettings({ embedded: emb.checked }));
    const embRow = h('div', { class: 'field settings-dev' },
      h('label', { class: 'toggle', for: 'set-embedded' }, emb, h('span', { class: 'toggle__track' }), h('span', { class: 'strong', text: t('embedded.setting') })),
      h('div', { class: 'field__hint', text: t('embedded.settingHint') }));

    const notif = h('input', { type: 'checkbox', id: 'set-notifications', checked: s.notifications !== false });
    notif.addEventListener('change', () => actions.updateSettings({ notifications: notif.checked }));
    const upd = h('input', { type: 'checkbox', id: 'set-autoupdate', checked: s.autoUpdate !== false });
    upd.addEventListener('change', () => actions.updateSettings({ autoUpdate: upd.checked }));
    const autoInst = h('input', { type: 'checkbox', id: 'set-autoinstall', checked: s.autoInstallUpdates !== false });
    autoInst.addEventListener('change', () => actions.updateSettings({ autoInstallUpdates: autoInst.checked }));
    const auto = h('input', { type: 'checkbox', id: 'set-autolaunch', checked: !!s.autoLaunch });
    auto.addEventListener('change', () => actions.updateSettings({ autoLaunch: auto.checked }));
    const bg = h('input', { type: 'checkbox', id: 'set-background', checked: s.keepInBackground === true });
    bg.addEventListener('change', () => actions.updateSettings({ keepInBackground: bg.checked }));
    const isMac = (store.get().win && store.get().win.platform) === 'darwin'; // macOS already keeps the app open
    const redo = h('button', { class: 'btn', type: 'button', text: t('settings.restartWalkthrough') });
    redo.addEventListener('click', () => { dlg.close('walkthrough'); onWalkthrough(); });

    const sourcesSection = () => {
      const st = store.get();
      const map = normalizeAgentsEnabled(st.settings.agentsEnabled, st.settings.deepseekEnabled);
      const rows = SOURCES.map((id) => {
        const on = isSourceEnabled(st.settings, id);
        const lastOn = on && !canDisableSource(st.settings, id);
        const sw = h('input', { type: 'checkbox', id: 'set-src-' + id, checked: on, disabled: lastOn, attrs: { role: 'switch', 'aria-checked': String(on), 'aria-label': t('sources.name.' + id) } });
        sw.addEventListener('change', async () => {
          await actions.updateSettings({ agentsEnabled: { ...map, [id]: sw.checked } });
          if (id === 'deepseek' && sw.checked) actions.refreshDeepseek(false);
        });
        const swEl = h('label', { class: 'toggle', for: 'set-src-' + id, title: lastOn ? t('sources.lastOn') : '' }, sw, h('span', { class: 'toggle__track' }));
        let chip; const acts = [];
        if (!on) chip = h('span', { class: 'badge badge--muted' }, t('sources.off'));
        else if (id === 'deepseek') {
          const ok = !!(st.deepseek && st.deepseek.configured);
          chip = h('span', { class: 'badge badge--' + (ok ? 'green' : 'amber') }, h('span', { class: 'badge__dot' }), t(ok ? 'sources.keySaved' : 'sources.needsKey'));
        } else {
          const known = st.signedIn[id];
          const c = statusChip(known);
          chip = h('span', { class: 'badge badge--' + c.tone }, h('span', { class: 'badge__dot' }), t(c.key));
          if (id === 'opencode') {
            const found = !!(st.health && st.health.opencode && st.health.opencode.found);
            if (!st.health) acts.push(h('span', { class: 'xs faint', text: t('sources.checking') })); // first health check still running
            else if (!found) acts.push(h('button', { class: 'btn btn--sm btn--primary', type: 'button', text: t('sources.installOpencode'), on: { click: () => actions.installOpencode() } }));
            else acts.push(h('button', { class: 'btn btn--sm' + (known === true ? '' : ' btn--primary'), type: 'button', text: known === true ? t('login.opencodeAddProvider') : t('banner.signIn'), on: { click: () => actions.openLogin('opencode') } }));
          } else if (known === true) acts.push(h('button', { class: 'btn btn--sm', type: 'button', text: t('login.signOut'), on: { click: () => (id === 'claude' ? actions.signOut(id) : actions.openLogin(id)) } }));
          else acts.push(h('button', { class: 'btn btn--sm btn--primary', type: 'button', text: t('banner.signIn'), on: { click: () => actions.openLogin(id) } }));
        }
        return h('div', { class: 'list-row' + (on ? '' : ' is-off') },
          agentIcon(id === 'deepseek' ? 'claude' : id, { size: 18 }),
          h('div', { class: 'list-row__main' }, h('div', { class: 'list-row__title', text: t('sources.name.' + id) })),
          chip, ...acts, swEl);
      });
      return h('div', { class: 'settings-accounts' },
        h('div', { class: 'field__label', text: t('settings.sources') }),
        h('div', { class: 'card card--flush' }, ...rows),
        h('div', { class: 'field__hint', text: t('settings.sourcesHint') }),
        deepseekSection());
    };

    body.replaceChildren(...[
      h('div', { class: 'settings-grid' },
        field(t('settings.language'), lang),
        field(t('settings.theme'), theme)),
      devRow,
      embRow,
      field(t('settings.codeTheme'), code),
      h('div', { class: 'settings-preview-wrap', attrs: { 'aria-label': t('settings.codeTheme') } }, preview),
      sourcesSection(),
      field(t('settings.claudePath'), pathInput('set-claude-path', 'claudePath'), t('settings.pathHint')),
      field(t('settings.agyPath'), pathInput('set-agy-path', 'agyPath'), t('settings.pathHint')),
      field(t('settings.opencodePath'), pathInput('set-opencode-path', 'opencodePath'), t('settings.pathHint')),
      isMac ? null : h('label', { class: 'toggle', for: 'set-background' }, bg, h('span', { class: 'toggle__track' }), h('span', { text: t('settings.background') })),
      h('label', { class: 'toggle', for: 'set-autolaunch' }, auto, h('span', { class: 'toggle__track' }), h('span', { text: t('settings.autoLaunch') })),
      h('label', { class: 'toggle', for: 'set-notifications' }, notif, h('span', { class: 'toggle__track' }), h('span', { text: t('work.settings.notifications') })),
      h('label', { class: 'toggle', for: 'set-autoupdate' }, upd, h('span', { class: 'toggle__track' }), h('span', { text: t('work.settings.autoUpdate') })),
      h('label', { class: 'toggle', for: 'set-autoinstall' }, autoInst, h('span', { class: 'toggle__track' }), h('span', { text: t('work.settings.autoInstall') })),
      h('div', null, redo)].filter(Boolean));

    if (activeId) { const el = dlg.el.querySelector('#' + activeId); if (el) el.focus(); }
  }

  render();
  const unsubLang = onChange(() => render());
  let lastSigned = store.get().signedIn;
  let lastDs = store.get().deepseek;
  let lastEnabled = store.get().settings.agentsEnabled;
  let lastHealth = store.get().health;
  let lastBg = store.get().settings.keepInBackground;
  const unsubStore = store.subscribe((st) => {
    if (st.signedIn !== lastSigned) { lastSigned = st.signedIn; render(); }
    else if (st.deepseek !== lastDs) { lastDs = st.deepseek; render(); }
    else if (st.settings.agentsEnabled !== lastEnabled) { lastEnabled = st.settings.agentsEnabled; render(); }
    else if (st.settings.keepInBackground !== lastBg) { lastBg = st.settings.keepInBackground; render(); } // changed from the tray menu
    else if (st.health !== lastHealth) { lastHealth = st.health; render(); } // e.g. OpenCode found after the first check
  });
  unsub = () => { unsubLang(); unsubStore(); };
  return dlg;
}

// Questions with the REAL claude CLI (one short haiku turn): the card appears, the answer goes back into the SAME turn. Then the model
// picker, agent switch, palette, status bar and themes (no model calls). Run: npm run e2e:question   E2E_SHOTS=<dir> saves screenshots.
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, makeChecker, sleep } from './lib.mjs';

const { check, done } = makeChecker();
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'flowstate-question-')));
const proj = join(base, 'question-project');
mkdirSync(proj, { recursive: true });
let app = null;
const shot = async (name) => { if (!process.env.E2E_SHOTS) return; const r = await app.send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.E2E_SHOTS, name + '.png'), Buffer.from(r.data, 'base64')); };
const key = (k, mods = '') => app.ev(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true ${mods} })); return 1`);
const type = (sel, text) => app.ev(`const i = document.querySelector(${JSON.stringify(sel)}); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
try {
  app = await launch({ profile: join(base, 'profile'), port: 9623 });
  await app.ready();
  const p = await app.call(`window.flowstate.projects.add({ name: 'question-project', path: ${JSON.stringify(proj)}, agent: 'claude', mode: 'default', autoCommit: false })`);
  const P = JSON.stringify(p.id);
  await app.call(`window.flowstate.projects.update(${P}, { model: 'haiku' })`);
  await app.call(`window.flowstate.settings.set({ developerMode: true, theme: 'graphite', walkthroughDone: true, language: 'en' })`);
  await app.reload();
  await key('Escape');
  await app.waitFor(`[...document.querySelectorAll('button, [role=button], a, li')].some((n) => n.textContent.includes('question-project'))`);
  await app.ev(`[...document.querySelectorAll('button, [role=button], a, li')].find((n) => n.textContent.includes('question-project')).click(); return 1`);
  await app.waitFor(`!!document.getElementById('composer-input') && !document.getElementById('composer-input').disabled`);
  check('status bar shows agent and model in developer mode', /Claude/.test(await app.waitFor(`(() => { const b = document.querySelector('.statusbar'); return b && !b.hidden ? b.innerText : ''; })()`)));

  await type('#composer-input', 'Use the AskUserQuestion tool once to ask me "Which colour?" with the options Red and Blue. Then reply with exactly PICKED=<my choice> and nothing else.');
  await app.ev(`document.getElementById('composer-input').focus(); return 1`); await key('Enter');
  const card = await app.waitFor(`(() => { const c = document.querySelector('.question-card'); return c ? c.innerText : ''; })()`, 90000);
  check('the question card shows the options, an own-answer box and Skip', /Red/.test(card) && /Blue/.test(card) && /Skip/.test(card), card);
  await app.waitFor(`/waiting for your answer/.test(document.querySelector('.question-card').innerText)`, 15000);
  await sleep(1500);
  check('the turn is still running while it waits', (await app.call(`window.flowstate.agent.status(${P})`)).running === true);
  check('the bar above the composer points at the question', await app.ev(`const b = document.querySelector('.question-bar'); return !!b && !b.hidden`));
  check('no "Thinking" line while it waits', await app.ev(`return !document.querySelector('.live-status')`));
  check('Send is off until something is chosen', await app.ev(`return document.querySelector('.question-card .btn--primary').disabled`));
  await shot('question');
  await app.ev(`[...document.querySelectorAll('.question-card__opt')].find((x) => /Blue/.test(x.textContent)).querySelector('input').click(); document.querySelector('.question-card .btn--primary').click(); return 1`);
  check('Claude continues the same turn with the answer', !!(await app.waitFor(`/PICKED=\\W*Blue/.test(document.querySelector('.main').innerText)`, 90000)));
  await app.waitFor(`!document.querySelector('.statusbar__state--running, .statusbar__state--question')`, 30000);
  const recs = await app.call(`window.flowstate.history.get(${P})`);
  check('only one user message: the answer was not sent as a new one', recs.filter((r) => r.t === 'user').length === 1);
  check('no approval card for the question', await app.ev(`return !document.querySelector('.approval-card')`));
  await shot('answered');

  await app.ev(`window.__seen = []; new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => { if (n.classList && (n.classList.contains('toast') || n.classList.contains('toast-stack') || n.classList.contains('modal'))) window.__seen.push(n.innerText); }))).observe(document.body, { childList: true, subtree: true }); return 1`);

  // model picker: every agent in one list, search, switch
  await app.ev(`document.querySelector('.mp__btn').click(); return 1`);
  await app.waitFor(`document.querySelectorAll('.mp__item').length > 1`, 60000);
  await sleep(4000);
  const agents = await app.ev(`return [...document.querySelectorAll('.mp__agent')].map((x) => x.innerText)`);
  check('the picker lists the models of several agents', agents.length >= 2, JSON.stringify(agents));
  await shot('picker');
  await type('.mp__search', 'opus');
  const found = await app.ev(`return [...document.querySelectorAll('.mp__item')].map((x) => x.innerText)`);
  check('search filters the models', found.length > 0 && found.every((x) => /opus/i.test(x)), JSON.stringify(found).slice(0, 300));
  await app.ev(`const i = document.querySelector('.mp__search'); i.focus(); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1`);
  await app.waitFor(`/Now using/.test(document.querySelector('.main').innerText)`, 15000);
  const after = (await app.call('window.flowstate.projects.list()')).find((x) => x.id === p.id);
  check('choosing a model saves it and leaves a note in the chat', after.model !== 'haiku', JSON.stringify(after.model));
  if (await app.ev(`const b = document.querySelector('.seg-agent__item--agy'); return !!b && !b.hidden && !b.disabled`)) {
    await app.ev(`document.querySelector('.seg-agent__item--agy').click(); return 1`);
    await app.waitFor(`/Now using Antigravity/.test(document.querySelector('.main').innerText)`, 30000);
    const sw = (await app.call('window.flowstate.projects.list()')).find((x) => x.id === p.id);
    check('switching agent drops the old model and session', sw.agent === 'agy' && !sw.model && !sw.sessionId, JSON.stringify(sw));
    check('the conversation list shows the new agent', !!(await app.waitFor(`/Antigravity/.test(document.querySelector('#threads-select').selectedOptions[0].text)`, 8000).catch(() => false)));
  }

  // palette + themes
  // the shortcut belongs to the native menu, which synthetic page events do not reach: use the status bar button
  await app.ev(`[...document.querySelectorAll('.statusbar__item')].pop().click(); return 1`);
  await app.waitFor(`!!document.querySelector('.palette__item')`, 5000);
  await type('.palette__input', 'theme nord');
  await shot('palette');
  await key('Enter');
  check('the palette runs a command (theme Nord)', !!(await app.waitFor(`document.documentElement.dataset.theme === 'nord'`, 5000)));
  for (const th of ['graphite', 'tokyo', 'mocha', 'nord', 'ocean', 'forest', 'crimson']) { if (!process.env.E2E_SHOTS) break; await app.ev(`document.documentElement.dataset.theme = '${th}'; return 1`); await sleep(250); await shot('theme-' + th); }
  check('no renderer errors', app.problems.length === 0, app.problems.join(' | ').slice(0, 400));
} catch (e) {
  check('e2e ran without exception', false, e.stack || String(e));
  try { console.log('messages shown:', await app.ev('return JSON.stringify(window.__seen)')); await shot('failure'); } catch { /* ignore */ }
} finally {
  if (app) await app.shutdown();
}
process.exit(done());

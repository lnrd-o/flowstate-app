// Background mode in the real app: closing hides the window, a second start brings the same one back, Quit really quits, and the status
// follows a real claude turn (one short haiku turn that asks a question). Run: npm run e2e:tray
import { mkdirSync, mkdtempSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, makeChecker, root, sleep, targets } from './lib.mjs';

const { check, done } = makeChecker();
const profile = mkdtempSync(join(tmpdir(), 'flowstate-tray-'));
const app = await launch({ profile, port: 9651 });
let ended = false; app.exited.then(() => { ended = true; });
const hidden = () => app.ev('return document.visibilityState');
try {
  await app.ready();
  const loaded = async (port) => { for (let i = 0; i < 100 && (await targets(port)).some((x) => x.url.includes('splash.html')); i++) await sleep(200); await sleep(500); }; // the window is shown when the splash goes
  await loaded(9651);
  await app.call(`window.flowstate.settings.set({ walkthroughDone: true, language: 'en', keepInBackground: true })`);
  await app.ev(`window.flowstate.window.action('close'); return 1`);
  check('closing hides the window', !!(await app.waitFor(`document.visibilityState === 'hidden'`, 5000).catch(() => false)), await hidden());
  await sleep(2500);
  check('the app keeps running and answers', !ended && Array.isArray(await app.call('window.flowstate.projects.list()')));
  const exe = process.env.E2E_EXE || join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const extra = spawn(exe, [...(process.env.E2E_EXE ? [] : [root]), `--user-data-dir=${profile}`], { stdio: 'ignore' });
  const extraEnded = new Promise((r) => extra.on('exit', r));
  check('starting it again brings the window back', !!(await app.waitFor(`document.visibilityState === 'visible'`, 10000).catch(() => false)));
  await app.ev(`window.flowstate.window.action('close'); return 1`);
  await app.waitFor(`document.visibilityState === 'hidden'`, 5000);

  // the status shown next to the clock, while the window is hidden
  const proj = join(profile, 'tray-project'); mkdirSync(proj);
  const p = await app.call(`window.flowstate.projects.add({ name: 'tray-project', path: ${JSON.stringify(proj)}, agent: 'claude', mode: 'default', autoCommit: false })`);
  const P = JSON.stringify(p.id);
  await app.call(`window.flowstate.projects.update(${P}, { model: 'haiku' })`);
  await app.ev(`window.__ask = null; window.flowstate.onAgentEvent((x) => { const e = x.event || x; if (e.type === 'question' && e.live) window.__ask = e; }); return 1`);
  const status = () => app.call('window.flowstate.app.info()').then((i) => i.status);
  const until = async (want, ms) => { const end = Date.now() + ms; let s; do { s = await status(); if (s === want) return true; await sleep(150); } while (Date.now() < end); return s; };
  const is = async (name, want, ms) => { const r = await until(want, ms); check(name, r === true, 'status: ' + r); };
  await is('status: standby', 'standby', 5000);
  await app.call(`window.flowstate.agent.send({ projectId: ${P}, text: 'Use the AskUserQuestion tool once to ask me "Which colour?" with the options Red and Blue. Then reply with only my choice.' })`);
  await is('status: working', 'working', 5000);
  await is('status: asking', 'asking', 60000);
  await app.ev(`const q = window.__ask; await window.flowstate.agent.answer({ projectId: ${P}, questionId: q.id, answers: q.questions.map((x) => ({ question: x.question, header: x.header, choices: ['Blue'] })) }); return 1`);
  await is('status: finished', 'done', 60000);
  await extraEnded; // a start that is still closing would swallow the next one
  check('Quit ends the app even while hidden', await app.quitGracefully(10000));
  check('no renderer errors', app.problems.length === 0, app.problems.join(' | ').slice(0, 300));
} catch (e) { check('e2e ran without exception', false, e.stack || String(e)); } finally { await app.shutdown(); }

const b = await launch({ profile, port: 9652 });
await b.ready();
await b.call('window.flowstate.settings.set({ keepInBackground: false })');
b.ev(`window.flowstate.window.action('close'); return 1`).catch(() => {});
check('switched off: closing quits as before', (await Promise.race([b.exited, sleep(10000).then(() => 'timeout')])) !== 'timeout');
await b.shutdown();
process.exit(done());

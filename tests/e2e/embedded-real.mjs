// Embedded mode with the REAL PlatformIO and the REAL claude CLI (one short haiku turn): switch in Settings, a build that fails to link,
// "Fix with AI" and the automatic second build. Needs PlatformIO with the espressif32 platform installed; no board needed.
// Run: npm run e2e:embedded   E2E_SHOTS=<dir> saves screenshots, E2E_FW=<dir> uses that firmware folder (its src/main.cpp is overwritten).
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, makeChecker, sleep } from './lib.mjs';

const { check, done } = makeChecker();
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'flowstate-embedded-')));
const proj = process.env.E2E_FW || join(realpathSync.native(tmpdir()), 'flowstate-e2e-firmware'); // kept between runs: the framework is compiled once
mkdirSync(join(proj, 'src'), { recursive: true });
if (!process.env.E2E_FW) writeFileSync(join(proj, 'platformio.ini'), '[env:esp32dev]\nplatform = espressif32\nboard = esp32dev\nframework = arduino\nmonitor_speed = 115200\n');
const main = join(proj, 'src', 'main.cpp');
writeFileSync(main, '#include <Arduino.h>\n// Turns the status LED on.\nvoid ledOn();\nvoid setup() { pinMode(2, OUTPUT); }\nvoid loop() { ledOn(); delay(1000); }\n');
let app = null;
const shot = async (name) => { if (!process.env.E2E_SHOTS) return; const r = await app.send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(process.env.E2E_SHOTS, name + '.png'), Buffer.from(r.data, 'base64')); };
const text = () => app.ev(`return document.querySelector('#art-panel-embedded').innerText`);
try {
  app = await launch({ profile: join(base, 'profile'), port: 9631 });
  await app.ready();
  const p = await app.call(`window.flowstate.projects.add({ name: 'firmware-project', path: ${JSON.stringify(proj)}, agent: 'claude', mode: 'acceptEdits', autoCommit: false })`);
  await app.call(`window.flowstate.projects.update(${JSON.stringify(p.id)}, { model: 'haiku' })`);
  await app.call(`window.flowstate.threads.create(${JSON.stringify(p.id)}, { title: 'e2e', agent: 'claude' })`); // the folder is kept between runs: do not continue the last run's conversation
  await app.call(`window.flowstate.settings.set({ developerMode: true, theme: 'graphite', walkthroughDone: true, language: 'en' })`);
  await app.reload();
  await app.waitFor(`[...document.querySelectorAll('button, [role=button], a, li')].some((n) => n.textContent.includes('firmware-project'))`);
  await app.ev(`[...document.querySelectorAll('button, [role=button], a, li')].find((n) => n.textContent.includes('firmware-project')).click(); return 1`);
  await app.waitFor(`!!document.getElementById('composer-input') && !document.getElementById('composer-input').disabled`);
  check('off by default: no tab, and the backend refuses', await app.ev(`return !document.getElementById('art-tab-embedded') && await window.flowstate.embedded.info(${JSON.stringify(p.id)}).then(() => false, () => true)`));

  await app.ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true })); return 1`);
  if (!(await app.waitFor(`!!document.getElementById('set-embedded')`, 4000).catch(() => false))) { // the shortcut belongs to the native menu
    await app.ev(`[...document.querySelectorAll('.statusbar__item')].pop().click(); return 1`);
    await app.waitFor(`!!document.querySelector('.palette__input')`);
    await app.ev(`const i = document.querySelector('.palette__input'); i.value = 'settings'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1`);
    await app.waitFor(`!!document.getElementById('set-embedded')`);
  }
  await app.ev(`document.getElementById('set-embedded').click(); return 1`);
  check('the switch in Settings shows the tab', !!(await app.waitFor(`!!document.getElementById('art-tab-embedded')`, 5000)));
  await app.ev(`document.getElementById('set-embedded').scrollIntoView({ block: 'center' }); return 1`);
  await shot('emb-settings');
  await app.ev(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return 1`);
  await app.waitFor(`!document.getElementById('set-embedded')`, 5000);
  await app.ev(`document.getElementById('art-tab-embedded').click(); return 1`);
  await app.waitFor(`!!document.getElementById('emb-build')`, 30000);
  check('PlatformIO and the board are detected', /PlatformIO \d+\.\d+/.test(await text()) && /esp32dev/.test(await app.ev(`return document.getElementById('emb-target').selectedOptions[0].text`)), await text());

  await app.ev(`document.getElementById('emb-build').click(); return 1`);
  await app.waitFor(`!!document.getElementById('emb-stop')`, 10000);
  await sleep(6000);
  check('the icon next to the clock shows the firmware build', (await app.call('window.flowstate.app.info()')).status === 'building');
  await shot('emb-building');
  await app.waitFor(`!!document.getElementById('emb-fix')`, 240000);
  let tx = await text();
  check('the link error is shown with its file and line', /undefined reference to .ledOn/.test(tx) && /src\/main\.cpp:5/.test(tx), tx.slice(0, 1500));
  check('the link stage failed', await app.ev(`return !!document.querySelector('.emb__stage:nth-child(2).is-error')`));
  await app.waitFor(`/8\\.4\\.0/.test(document.querySelector('#art-panel-embedded').innerText)`, 40000);
  await shot('emb-error');

  await app.ev(`document.getElementById('emb-fix').click(); return 1`);
  await app.waitFor(`!!document.querySelector('.emb__fixing')`, 10000);
  await app.waitFor(`!!document.querySelector('.emb__result.is-ok')`, 300000, 500);
  tx = await text();
  check('Claude fixed the code and FlowState built it again', /void\s+ledOn\s*\(\s*(void)?\s*\)\s*\{/.test(readFileSync(main, 'utf8')), readFileSync(main, 'utf8'));
  check('memory, compiler and linker are shown', /Flash/.test(tx) && /RAM/.test(tx) && /xtensa-esp32-elf-g\+\+/.test(tx) && /memory\.ld/.test(tx), tx.slice(0, 1500));
  check('the fixing bar is gone', await app.ev(`return !document.querySelector('.emb__fixing')`));
  await app.waitFor(`/xtensa-esp32-elf-g\\+\\+ 8/.test(document.querySelector('#art-panel-embedded').innerText)`, 40000);
  await shot('emb-ok');
  for (const th of ['light', 'nord']) { if (!process.env.E2E_SHOTS) break; await app.ev(`document.documentElement.dataset.theme = '${th}'; return 1`); await sleep(250); await shot('emb-' + th); }

  // Stop really ends the build
  writeFileSync(main, readFileSync(main, 'utf8') + '\n');
  await app.ev(`document.getElementById('emb-build').click(); return 1`);
  await app.waitFor(`!!document.getElementById('emb-stop')`, 10000);
  await sleep(1500);
  await app.ev(`document.getElementById('emb-stop').click(); return 1`);
  check('Stop ends the build', !!(await app.waitFor(`/Stopped/.test(document.querySelector('.emb__result')?.textContent || '')`, 15000)));

  await app.call(`window.flowstate.settings.set({ embedded: false })`);
  await app.reload();
  await sleep(500);
  check('switched off: the tab is gone and another one is shown', await app.ev(`return !document.getElementById('art-tab-embedded') && !!document.querySelector('.artifacts__panel:not([hidden])')`));
  check('no renderer errors', app.problems.length === 0, app.problems.join(' | ').slice(0, 400));
} catch (e) {
  check('e2e ran without exception', false, e.stack || String(e));
  try { await shot('emb-failure'); console.log((await text()).slice(0, 1500)); } catch { /* ignore */ }
} finally {
  if (app) await app.shutdown();
}
process.exit(done());

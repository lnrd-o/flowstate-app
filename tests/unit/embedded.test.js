// Embedded mode: parsing (lines captured from real PlatformIO 6.1 / ESP32 builds, paths shortened; Arduino lines follow the arduino-cli docs) and the service.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyCommand, createBuildReader, embeddedPrompt, parseDiagnostic, parsePlatformioIni, parseSketchYaml, pct } from '../../src/shared/embedded.js';
import { FQBN_RE, PORT_RE, commandFor, create, findTargets, findTools, parsePorts } from '../../src/main/svc/embedded.js';
import { afterAgentTurn, projectRel } from '../../src/renderer/components/embedded-tab.js';
import { tabsFor } from '../../src/renderer/components/artifacts.js';

const PY = '"C:\\Python312\\python.exe" "C:\\pio\\packages\\tool-esptoolpy\\esptool.py" --chip esp32 elf2image --flash_mode dio -o ';
const GOOD = [
  'Processing esp32dev (platform: espressif32; board: esp32dev; framework: arduino)',
  PY + '.pio\\build\\esp32dev\\bootloader.bin C:\\pio\\bootloader_dio_40m.elf',
  'Using tempfile C:\\fw\\.pio\\build\\esp32dev\\tmp1.tmp for command line:',
  'xtensa-esp32-elf-gcc -o .pio/build/esp32dev/FrameworkArduino/esp32-hal.c.o -c -Os C:/pio/packages/framework/cores/esp32/esp32-hal.c',
  'xtensa-esp32-elf-gcc @C:\\fw\\.pio\\build\\esp32dev\\tmp1.tmp',
  'xtensa-esp32-elf-g++ -o .pio/build/esp32dev/src/main.cpp.o -c -std=gnu++11 -Os -DF_CPU=240000000L -Isrc src/main.cpp',
  'src/main.cpp:3:19: warning: unused variable \'unused\' [-Wunused-variable]',
  'xtensa-esp32-elf-gcc-ar rc .pio\\build\\esp32dev\\libFrameworkArduino.a .pio\\build\\esp32dev\\a.o',
  'xtensa-esp32-elf-g++ -o .pio\\build\\esp32dev\\firmware.elf -Wl,--gc-sections -T memory.ld -T sections.ld -Wl,-Map="C:\\fw\\firmware.map" .pio\\build\\esp32dev\\src\\main.cpp.o -lc -lm -lc',
  'MethodWrapper(["checkprogsize"], [".pio\\build\\esp32dev\\firmware.elf"])',
  'RAM:   [=         ]   6.7% (used 21904 bytes from 327680 bytes)',
  'Flash: [==        ]  21.5% (used 281393 bytes from 1310720 bytes)',
  '.debug_info                                  3424965            0',
  PY + '.pio\\build\\esp32dev\\firmware.bin .pio\\build\\esp32dev\\firmware.elf',
];
const feed = (lines, o) => { const r = createBuildReader(o); const shown = lines.map((l) => r.feed(l)).filter(Boolean); return { r, shown }; };

test('platformio.ini: [env] inheritance, extends, variables, comments, defaults', () => {
  const { envs, defaults } = parsePlatformioIni('[platformio]\ndefault_envs = b\n[common]\nspd = 9600\n[env]\nframework = arduino\n[base]\nplatform = espressif32\n; note\n[env:a]\nextends = base\nboard = esp32dev ; mine\nmonitor_speed = ${common.spd}\nlib_deps =\n  x/y\n  z = 1\n[env:b]\nplatform = atmelavr\nboard = uno\nmonitor_port = COM3\n');
  assert.deepEqual(defaults, ['b']);
  assert.deepEqual(envs[0], { env: 'a', board: 'esp32dev', platform: 'espressif32', framework: 'arduino', monitorSpeed: 9600, uploadPort: null });
  assert.equal(envs[1].uploadPort, 'COM3');
  assert.deepEqual(parsePlatformioIni('[env:x]\nextends = env:x\n').envs.length, 1); // a loop does not hang
  assert.deepEqual(parseSketchYaml('default_fqbn: arduino:avr:uno\ndefault_port: "/dev/ttyACM0"\n'), { fqbn: 'arduino:avr:uno', port: '/dev/ttyACM0' });
});

test('a good build: stages, compiler, linker, memory, short output', () => {
  const { r, shown } = feed(GOOD);
  assert.equal(r.report.stage, 'image');
  r.finish(true);
  const x = r.report;
  assert.deepEqual(x.stages, { compile: 'done', link: 'done', image: 'done', upload: 'idle' });
  assert.equal(x.compiled, 2);
  assert.equal(x.compiler.name, 'xtensa-esp32-elf-g++');
  assert.match(x.compileCommand, /src\/main\.cpp$/);
  assert.deepEqual(x.linker.scripts, ['memory.ld', 'sections.ld']);
  assert.deepEqual(x.linker.libs, ['c', 'm']);
  assert.equal(x.linker.map, 'C:\\fw\\firmware.map');
  assert.equal(x.linker.gcSections, true);
  assert.deepEqual([pct(x.memory.ram), pct(x.memory.flash)], [6.7, 21.5]);
  assert.deepEqual([x.errors, x.warnings], [0, 1]);
  assert.deepEqual(shown.filter((l) => /^(Compile|Link|Create)/.test(l)), ['Compile esp32-hal.c', 'Compile main.cpp', 'Link firmware.elf', 'Create firmware image']);
  assert.ok(!shown.some((l) => /tempfile|MethodWrapper|debug_info|python/.test(l)));
});

test('compile errors and a link error (one per symbol, path relative to the project)', () => {
  const c = feed([...GOOD.slice(0, 4), 'src/a.cpp:2:10: fatal error: Nope.h: No such file or directory']).r;
  c.finish(false);
  assert.equal(c.report.stages.compile, 'error');
  assert.deepEqual(c.report.diagnostics[0], { severity: 'error', file: 'src/a.cpp', line: 2, col: 10, message: 'Nope.h: No such file or directory', stage: 'compile' });
  const ld = 'c:/pio/toolchain/bin/../lib/gcc/xtensa-esp32-elf/8.4.0/../../../../xtensa-esp32-elf/bin/ld.exe: ';
  const l = feed([...GOOD.slice(0, 9), ld + '.pio\\build\\esp32dev\\src\\main.cpp.o:(.literal._Z4loopv+0x0): undefined reference to `missing()\'',
    ld + '.pio\\build\\esp32dev\\src\\main.cpp.o: in function `loop()\':', 'C:\\work\\fw/src/main.cpp:4: undefined reference to `missing()\'', 'collect2.exe: error: ld returned 1 exit status'], { root: 'C:\\work\\fw' }).r;
  l.finish(false);
  assert.deepEqual([l.report.stages.link, l.report.errors], ['error', 1]);
  assert.deepEqual(l.report.diagnostics.filter((d) => d.severity === 'error'), [{ severity: 'error', file: 'src/main.cpp', line: 4, col: null, message: 'undefined reference to `missing()\'', stage: 'link' }]);
  assert.match(parseDiagnostic("ld: region `dram0_0_seg' overflowed by 5000 bytes").message, /overflowed by 5000/);
});

test('Arduino output: quoted tool paths and the sketch size', () => {
  const { r } = feed(['"C:\\A 15\\avr\\bin/avr-g++" -c -g -Os -mmcu=atmega328p "C:\\Temp\\sketches\\1\\sketch\\Blink.ino.cpp" -o "C:\\Temp\\sketches\\1\\sketch\\Blink.ino.cpp.o"',
    '"C:\\A 15\\avr\\bin/avr-gcc" -Os -Wl,--gc-sections -mmcu=atmega328p -o "C:\\Temp\\Blink.ino.elf" "C:\\Temp\\a.o" -lm',
    'Sketch uses 924 bytes (2%) of program storage space. Maximum is 32256 bytes.', 'Global variables use 9 bytes (0%) of dynamic memory, leaving 2039 bytes for local variables. Maximum is 2048 bytes.']);
  assert.equal(r.report.compiler.name, 'avr-g++');
  assert.equal(r.report.linker.name, 'avr-gcc');
  assert.deepEqual(r.report.memory, { flash: { used: 924, max: 32256 }, ram: { used: 9, max: 2048 } });
  assert.equal(classifyCommand('Archiving something'), null);
});

test('commands, ports and board names', () => {
  const pio = { kind: 'pio', env: 'e' }; const ino = { kind: 'ino', fqbn: null }; const tl = { platformio: 'P', arduino: 'A' };
  assert.deepEqual(commandFor('upload', pio, tl, { port: 'COM3' }), { file: 'P', args: ['run', '-e', 'e', '-v', '-t', 'upload', '--upload-port', 'COM3'] });
  assert.deepEqual(commandFor('upload', ino, tl, { port: 'COM3', fqbn: 'arduino:avr:uno', cwd: 'S' }).args, ['compile', '--verbose', '--fqbn', 'arduino:avr:uno', '--upload', '--port', 'COM3', 'S']);
  assert.deepEqual(parsePorts('pio', '[{"port":"COM3","description":"CP210x"},{"port":"COM9","description":"Bluetooth link"}]'), [{ port: 'COM3', name: 'CP210x', fqbn: null }]);
  assert.deepEqual(parsePorts('ino', '{"detected_ports":[{"port":{"address":"/dev/ttyACM0"},"matching_boards":[{"name":"Uno","fqbn":"arduino:avr:uno"}]}]}'), [{ port: '/dev/ttyACM0', name: 'Uno', fqbn: 'arduino:avr:uno' }]);
  assert.deepEqual(parsePorts('pio', null), []);
  for (const bad of ['--x', 'COM3 & calc', '../x']) assert.ok(!PORT_RE.test(bad));
  assert.ok(!FQBN_RE.test('--help') && FQBN_RE.test('esp32:esp32:esp32:PSRAM=on'));
});

test('tools: PlatformIO own folder first, Arduino CLI inside Arduino IDE 2', () => {
  const have = new Set(['C:\\U\\.platformio\\penv\\Scripts\\pio.exe', 'C:\\Py\\pio.exe', 'C:\\L\\Programs\\Arduino IDE\\resources\\app\\lib\\backend\\resources\\arduino-cli.exe']);
  const r = findTools({ platform: 'win32', env: { USERPROFILE: 'C:\\U', LOCALAPPDATA: 'C:\\L', PATH: 'C:\\Py' }, fsx: { existsSync: (p) => have.has(p) } });
  assert.equal(r.platformio, 'C:\\U\\.platformio\\penv\\Scripts\\pio.exe');
  assert.match(r.arduino, /arduino-cli\.exe$/);
  assert.equal(r.arduinoIde1, null);
});

test('messages to the agent carry the board, the errors and no upload', () => {
  const { r } = feed([...GOOD.slice(0, 6), "src/main.cpp:3:28: error: 'x' was not declared in this scope"]);
  const m = embeddedPrompt('fix', { target: { kind: 'pio', dir: 'fw', env: 'esp32dev', board: 'esp32dev' }, report: r.report, log: ['Compile main.cpp', 'boom'] });
  assert.match(m, /esp32dev/); assert.match(m, /src\/main\.cpp:3:28: 'x' was not declared/); assert.match(m, /Do not upload/); assert.doesNotMatch(m, /^Compile main/m);
});

test('panel helpers: the tab only when enabled, links only inside the project', () => {
  assert.ok(!tabsFor(true).includes('embedded') && tabsFor(false, true).includes('embedded'));
  assert.equal(projectRel('firmware', 'src\\main.cpp'), 'firmware/src/main.cpp');
  for (const f of ['C:/x/a.h', '../a.h', '.pio/libdeps/a.h', '/usr/a.h', null]) assert.equal(projectRel('', f), '');
});

test('after the agent turn: build, wait for an approval, or stop', () => {
  const chat = (...messages) => ({ running: false, turn: { id: 2, endedAt: 1 }, messages: [{ turn: 1, role: 'error' }, ...messages.map((m) => ({ turn: 2, ...m }))] });
  const blocked = (kind) => ({ role: 'tool', kind, status: 'blocked' }); const changed = { role: 'tool', kind: 'edit', status: 'done', change: { path: 'a' } };
  assert.equal(afterAgentTurn(chat(changed)), 'build');
  assert.equal(afterAgentTurn(chat(blocked('command'), changed, { role: 'approval' })), 'build'); // seen live: only an inspection command was refused
  assert.equal(afterAgentTurn(chat(blocked('command'), { role: 'approval' })), 'wait');
  assert.equal(afterAgentTurn(chat(changed, blocked('edit'), { role: 'approval' })), 'wait');
  assert.equal(afterAgentTurn(chat(changed, { role: 'system', key: 'chat.stopped' })), 'stop');
  assert.equal(afterAgentTurn(chat({ role: 'error' })), 'stop');
});

function setup({ on = true, code = 0, lines = GOOD } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-emb-'));
  fs.mkdirSync(path.join(dir, 'fw')); fs.mkdirSync(path.join(dir, 'Blink')); fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fw', 'platformio.ini'), '[env:esp32dev]\nboard = esp32dev\nupload_port = COM3\n');
  fs.writeFileSync(path.join(dir, 'Blink', 'Blink.ino'), '');
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'platformio.ini'), '[env:no]\n');
  const win = process.platform === 'win32';
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const pio = path.join(bin, win ? 'pio.exe' : 'pio'); fs.writeFileSync(pio, '', { mode: 0o755 });
  const calls = []; const events = []; const killed = []; const ptys = []; const settings = { embedded: on }; let release;
  const gate = new Promise((r) => { release = r; });
  const svc = create({
    projects: { get: (id) => (id === 'p' ? { id: 'p', path: dir } : null) }, settings: { get: () => settings }, push: (_c, e) => events.push(e),
    env: { PATH: bin, HOME: dir, USERPROFILE: dir }, kill: (c) => { killed.push(c); release({ code: 1 }); },
    execFile: (_f, args, _o, cb) => cb(null, args[0] === '--version' ? 'PlatformIO Core, version 6.1.19' : ''),
    run: (file, args, o) => { calls.push({ file, args, cwd: o.cwd }); o.onChild('child'); lines.forEach((l) => o.onLine(l)); return code === 'wait' ? gate : Promise.resolve({ code }); },
    ptySpawn: (file, args) => { const ex = []; const p = { args, data: null, written: [], onData: (f) => { p.data = f; }, onExit: (f) => ex.push(f), write: (d) => p.written.push(d), kill: () => ex.forEach((f) => f({})) }; ptys.push(p); return p; },
  });
  return { dir, svc, calls, events, killed, ptys, settings };
}
// the service reads the real environment outside Windows (spawnEnv), so its process tests run on Windows only
const onWin = { skip: process.platform !== 'win32' };

test('finding firmware projects skips dependency folders', () => {
  const { dir } = setup();
  assert.deepEqual(findTargets(dir).map((x) => x.id).sort(), ['ino:Blink', 'pio:fw:esp32dev']);
});

test('off in Settings: nothing can run', async () => {
  const { svc, calls } = setup({ on: false });
  await assert.rejects(svc.info('p'), /off/);
  await assert.rejects(svc.start('p', { action: 'build', targetId: 'pio:fw:esp32dev' }), /off/);
  assert.equal(calls.length, 0);
});

test('build: runs in the firmware folder, reports the end; wrong input is refused', onWin, async () => {
  const { svc, calls, events, dir } = setup();
  assert.equal((await svc.info('p')).tools.platformio.version, '6.1.19');
  assert.equal((await svc.start('p', { action: 'build', targetId: 'pio:fw:esp32dev' })).ok, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[0].cwd, path.join(dir, 'fw'));
  assert.deepEqual(events.map((e) => e.kind).slice(0, 3), ['state', 'log', 'done']);
  assert.equal(events.find((e) => e.kind === 'done').build.ok, true);
  assert.deepEqual(await svc.start('p', { action: 'build', targetId: 'ino:Blink' }), { ok: false, error: 'no-tool' });
  await assert.rejects(svc.start('p', { action: 'build', targetId: 'pio:../x:e' }), /not found/);
  await assert.rejects(svc.start('p', { action: 'upload', targetId: 'pio:fw:esp32dev', port: '--x' }), /port/);
  await assert.rejects(svc.start('p', { action: 'rm', targetId: 'pio:fw:esp32dev' }), /action/);
});

test('one build at a time; Stop ends it', onWin, async () => {
  const { svc, events, killed } = setup({ code: 'wait' });
  await svc.start('p', { action: 'build', targetId: 'pio:fw:esp32dev' });
  assert.deepEqual(await svc.start('p', { action: 'build', targetId: 'pio:fw:esp32dev' }), { ok: false, error: 'busy' });
  svc.stop('p');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(killed, ['child']);
  const d = events.find((e) => e.kind === 'done').build;
  assert.deepEqual([d.running, d.ok, d.stopped], [false, false, true]);
});

test('serial monitor: text, sending, released for an upload and opened again', onWin, async () => {
  const { svc, events, ptys, calls } = setup();
  assert.equal((await svc.monitorStart('p', { targetId: 'pio:fw:esp32dev', port: 'COM3', baud: 9600 })).ok, true);
  assert.deepEqual(ptys[0].args.slice(0, 6), ['device', 'monitor', '--port', 'COM3', '--baud', '9600']);
  ptys[0].data('\x1b[31mhello\x1b[0m\r\n');
  assert.equal(events.find((e) => e.kind === 'serial').text, 'hello\r\n');
  svc.monitorInput('p', 'ping');
  assert.deepEqual(ptys[0].written, ['ping\r\n']);
  await svc.start('p', { action: 'upload', targetId: 'pio:fw:esp32dev', port: 'COM3' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(calls[0].args.includes('upload'));
  assert.equal(ptys.length, 2);
  assert.equal((await svc.info('p')).monitor.port, 'COM3');
  svc.stopAll();
  assert.equal((await svc.info('p')).monitor, null);
});

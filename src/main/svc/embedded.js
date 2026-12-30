// Embedded development (Settings > Embedded, off by default): finds Arduino CLI / PlatformIO and the firmware projects inside a project folder,
// builds and uploads them, and opens the serial monitor. Looking never runs anything from the project; a build (which runs the project's own
// build scripts) and an upload start only from a user's click. The renderer names a target by id: paths are always resolved here.
import fs from 'node:fs';
import path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { CH } from '../../shared/ipc.js';
import { createBuildReader, parsePlatformioIni, parseSketchYaml } from '../../shared/embedded.js';
import { streamProcess } from '../proc.js';
import { killTree } from '../agents/base.js';
import { homeDir, isExecutableFile, spawnEnv } from '../platform.js';

const SKIP = new Set(['node_modules', '.git', '.pio', '.flowstate', 'dist', 'build', 'out', '.venv', 'venv', 'libdeps', 'managed_components']);
const MAX_DEPTH = 3;
const MAX_DIRS = 400;
const MAX_LOG = 600;
const MAX_SERIAL = 60 * 1024;
export const PORT_RE = /^(COM\d{1,3}|\/dev\/[A-Za-z0-9._-][A-Za-z0-9._/-]{0,100})$/;
export const FQBN_RE = /^[A-Za-z0-9_.]+:[A-Za-z0-9_.]+:[A-Za-z0-9_.]+(:[A-Za-z0-9_.,=]+)?$/;
const ACTIONS = ['build', 'upload', 'clean'];

/** Firmware projects under root -> [{id, kind:'pio'|'ino', dir, env, board, platform, framework, monitorSpeed, port, fqbn, isDefault}]. Reads files only. */
export function findTargets(root, fsx = fs) {
  const out = [];
  let budget = MAX_DIRS;
  const read = (f) => { try { return fsx.readFileSync(f, 'utf8'); } catch { return ''; } };
  const walk = (dir, rel, depth) => {
    if (budget-- <= 0) return;
    let list;
    try { list = fsx.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const files = list.filter((e) => e.isFile()).map((e) => e.name);
    if (files.includes('platformio.ini')) {
      const { envs, defaults } = parsePlatformioIni(read(path.join(dir, 'platformio.ini')));
      for (const e of envs) out.push({ id: `pio:${rel}:${e.env}`, kind: 'pio', dir: rel, env: e.env, board: e.board, platform: e.platform, framework: e.framework, monitorSpeed: e.monitorSpeed, port: PORT_RE.test(e.uploadPort || '') ? e.uploadPort : null, fqbn: null, isDefault: defaults.includes(e.env) });
      return; // its sub-folders (examples, libraries) belong to it
    }
    // an Arduino sketch is a folder with an .ino of the same name
    if (files.some((f) => f.toLowerCase() === `${path.basename(dir).toLowerCase()}.ino`)) {
      const y = parseSketchYaml(read(path.join(dir, 'sketch.yaml')));
      out.push({ id: `ino:${rel}`, kind: 'ino', dir: rel, env: null, board: y.fqbn, platform: null, framework: 'arduino', monitorSpeed: null, port: PORT_RE.test(y.port || '') ? y.port : null, fqbn: FQBN_RE.test(y.fqbn || '') ? y.fqbn : null, isDefault: false });
      return;
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of list) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) walk(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1);
  };
  walk(root, '', 0);
  return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/** Where the tools can be -> { platformio, arduino, arduinoIde1 } (absolute paths or null). */
export function findTools({ env = process.env, platform = process.platform, fsx = fs } = {}) {
  const win = platform === 'win32';
  const px = win ? path.win32 : path.posix;
  const home = homeDir(env, platform);
  const x = win ? '.exe' : '';
  const dirs = String(env.PATH ?? env.Path ?? '').split(win ? ';' : ':').map((d) => d.replace(/^"|"$/g, '')).filter((d) => px.isAbsolute(d));
  const first = (list) => list.find((p) => p && isExecutableFile(fsx, p, platform)) ?? null;
  const inPath = (n) => dirs.map((d) => px.join(d, n + x));
  const bundled = ['resources', 'app', 'lib', 'backend', 'resources', `arduino-cli${x}`];
  const pf = [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
  return {
    platformio: first([home && px.join(home, '.platformio', 'penv', win ? 'Scripts' : 'bin', `pio${x}`), ...inPath('pio'), ...inPath('platformio')]),
    arduino: first([...inPath('arduino-cli'),
      ...(win ? [...pf.flatMap((d) => [px.join(d, 'Arduino CLI', 'arduino-cli.exe'), px.join(d, 'Arduino IDE', ...bundled)]), env.LOCALAPPDATA && px.join(env.LOCALAPPDATA, 'Programs', 'Arduino IDE', ...bundled), env.LOCALAPPDATA && px.join(env.LOCALAPPDATA, 'Programs', 'arduino-ide', ...bundled)]
        : [platform === 'darwin' && '/Applications/Arduino IDE.app/Contents/Resources/app/lib/backend/resources/arduino-cli', '/opt/homebrew/bin/arduino-cli', '/usr/local/bin/arduino-cli', home && px.join(home, '.local', 'bin', 'arduino-cli'), home && px.join(home, 'bin', 'arduino-cli')])]),
    arduinoIde1: win ? first(pf.map((d) => px.join(d, 'Arduino', 'arduino_debug.exe'))) : null,
  };
}

/** Command for an action (pure). */
export function commandFor(action, target, tools, { port, fqbn, cwd } = {}) {
  if (target.kind === 'pio') {
    const args = ['run', '-e', target.env];
    if (action === 'clean') args.push('-t', 'clean'); else args.push('-v'); // -v prints the real compiler / linker commands
    if (action === 'upload') { args.push('-t', 'upload'); if (port) args.push('--upload-port', port); }
    return { file: tools.platformio, args };
  }
  const args = ['compile', '--verbose', '--fqbn', fqbn || target.fqbn];
  if (action === 'clean') args.push('--clean');
  if (action === 'upload') args.push('--upload', '--port', port);
  return { file: tools.arduino, args: [...args, cwd] };
}

/** Serial ports from `pio device list --json-output` or `arduino-cli board list --format json` (both of its shapes). */
export function parsePorts(kind, text) {
  let j;
  try { j = JSON.parse(text); } catch { return []; }
  const list = Array.isArray(j) ? j : j?.detected_ports ?? [];
  return list.map((p) => (kind === 'pio'
    ? { port: p.port, name: p.description && p.description !== 'n/a' ? p.description : '', fqbn: null }
    : { port: p.port?.address ?? p.address, name: p.matching_boards?.[0]?.name ?? p.port?.properties?.product ?? '', fqbn: p.matching_boards?.[0]?.fqbn ?? null }))
    .filter((p) => PORT_RE.test(p.port ?? '') && !/Bluetooth/i.test(p.name));
}

export function create({ projects, settings, push = () => {}, run = streamProcess, execFile = nodeExecFile, kill = killTree, ptySpawn = null, fsx = fs, env = process.env, platform = process.platform, now = Date.now }) {
  const builds = new Map(); // projectId -> { running, child, target, action, reader, log, startedAt }
  const monitors = new Map(); // projectId -> { pty, port, baud, buf, targetId }
  const compilers = new Map(); // target key -> {path, version}
  let versions = null;
  let last = null; // how the latest build ended (status icon)

  const childEnv = () => ({ ...(spawnEnv(platform) ?? env), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', NO_COLOR: '1', PLATFORMIO_NO_ANSI: 'true' });
  const enabled = () => settings.get().embedded === true;
  const need = (id) => {
    if (!enabled()) throw new Error('Embedded development is off (Settings)');
    const p = projects.get(id);
    if (!p) throw new Error('Unknown project');
    return p;
  };
  const out = (file, args, opts = {}) => new Promise((resolve) => {
    try { execFile(file, args, { windowsHide: true, timeout: 45000, maxBuffer: 64 * 1024 * 1024, env: childEnv(), ...opts }, (err, stdout) => resolve(err ? null : String(stdout))); } catch { resolve(null); }
  });
  const tools = () => findTools({ env: childEnv(), platform, fsx });
  const targetOf = (p, tid) => {
    const t = findTargets(p.path, fsx).find((x) => x.id === tid);
    if (!t) throw new Error('Firmware project not found');
    return { t, cwd: path.join(p.path, t.dir) };
  };
  const view = (b) => (b ? { running: b.running, ok: b.ok ?? null, stopped: !!b.stopped, action: b.action, targetId: b.target.id, startedAt: b.startedAt, ms: b.ms ?? null, report: b.reader.report } : null);
  const emit = (projectId, o) => push(CH.evEmbedded, { projectId, ...o });

  /** Full path and version of the compiler (the build output of PlatformIO only has its name). Best effort, once per target. */
  async function compilerDetails(p, b, cwd, tl) {
    const r = b.reader.report;
    const key = p.id + b.target.id;
    let c = compilers.get(key);
    if (!c) {
      let file = r.compiler && path.isAbsolute(r.compiler.path) ? r.compiler.path : null;
      if (!file && b.target.kind === 'pio') {
        const txt = await out(tl.platformio, ['project', 'metadata', '--json-output', '-e', b.target.env], { cwd });
        try { file = JSON.parse(txt.slice(txt.indexOf('{')))[b.target.env].cxx_path; } catch { /* older PlatformIO */ }
      }
      if (!file || !path.isAbsolute(file)) return;
      const v = await out(file, ['-dumpversion'], { timeout: 10000 });
      c = { path: file, name: path.basename(file).replace(/\.exe$/i, ''), version: v ? v.trim().slice(0, 40) : null };
      compilers.set(key, c);
    }
    r.compiler = { ...c };
    if (r.linker && !path.isAbsolute(r.linker.path)) r.linker.path = path.join(path.dirname(c.path), path.basename(r.linker.path) + (platform === 'win32' && !/\.exe$/i.test(r.linker.path) ? '.exe' : ''));
    if (builds.get(p.id) === b) emit(p.id, { kind: 'state', build: view(b) });
  }

  async function ptyFn() {
    if (ptySpawn) return ptySpawn;
    const mod = await import('@lydell/node-pty');
    return mod.spawn ?? mod.default?.spawn;
  }

  const api = {
    /** -> { tools:{platformio,arduino,arduinoIde1: {path,version}|null}, targets, build, log, monitor } */
    async info(id) {
      const p = need(id);
      const tl = tools();
      const sig = JSON.stringify(tl);
      if (versions?.sig !== sig) {
        const [a, b] = await Promise.all([tl.platformio ? out(tl.platformio, ['--version']) : null, tl.arduino ? out(tl.arduino, ['version']) : null]);
        versions = { sig, platformio: a?.match(/(\d+\.\d+[\w.]*)/)?.[1] ?? null, arduino: b?.match(/(\d+\.\d+[\w.-]*)/)?.[1] ?? null };
      }
      const b = builds.get(id);
      const m = monitors.get(id);
      return {
        tools: {
          platformio: tl.platformio ? { path: tl.platformio, version: versions.platformio } : null,
          arduino: tl.arduino ? { path: tl.arduino, version: versions.arduino } : null,
          arduinoIde1: tl.arduinoIde1 ? { path: tl.arduinoIde1, version: null } : null,
        },
        targets: findTargets(p.path, fsx), build: view(b), log: b ? b.log : [], monitor: m ? { port: m.port, baud: m.baud, buffer: m.buf } : null,
      };
    },
    async ports(id) {
      need(id);
      const tl = tools();
      if (tl.arduino) { const r = parsePorts('ino', await out(tl.arduino, ['board', 'list', '--format', 'json'])); if (r.length || !tl.platformio) return r; }
      return tl.platformio ? parsePorts('pio', await out(tl.platformio, ['device', 'list', '--json-output'])) : [];
    },
    /** Boards Arduino CLI can build for (installed cores). */
    async boards(id) {
      need(id);
      const tl = tools();
      if (!tl.arduino) return [];
      try { return (JSON.parse(await out(tl.arduino, ['board', 'listall', '--format', 'json'])).boards ?? []).filter((b) => FQBN_RE.test(b.fqbn ?? '')).map((b) => ({ name: String(b.name), fqbn: b.fqbn })).slice(0, 2000); } catch { return []; }
    },
    /** -> {ok:true} (progress arrives as ev:embedded) | {ok:false, error:'busy'|'no-tool'|'no-board'|'no-port'} */
    async start(id, { action, targetId, port, fqbn } = {}) {
      const p = need(id);
      if (!ACTIONS.includes(action)) throw new TypeError('invalid action');
      if (port != null && !PORT_RE.test(port)) throw new TypeError('invalid port');
      if (fqbn != null && !FQBN_RE.test(fqbn)) throw new TypeError('invalid board');
      if (builds.get(id)?.running) return { ok: false, error: 'busy' };
      const { t, cwd } = targetOf(p, targetId);
      const tl = tools();
      if (!(t.kind === 'pio' ? tl.platformio : tl.arduino)) return { ok: false, error: 'no-tool' };
      if (t.kind === 'ino' && !(fqbn || t.fqbn)) return { ok: false, error: 'no-board' };
      if (t.kind === 'ino' && action === 'upload' && !port) return { ok: false, error: 'no-port' };
      const c = commandFor(action, t, tl, { port, fqbn, cwd });
      const b = { running: true, target: t, action, reader: createBuildReader({ root: cwd }), log: [], startedAt: now(), child: null };
      builds.set(id, b);
      // The monitor holds the serial port: close it for the upload and open it again afterwards (as the Arduino IDE does).
      const mon = action === 'upload' ? monitors.get(id) : null;
      if (mon) await api.monitorStop(id);
      if (b.stopped) { b.running = false; b.ok = false; b.ms = 0; emit(id, { kind: 'done', build: view(b) }); return { ok: true }; }
      emit(id, { kind: 'state', build: view(b) });
      let pending = [];
      let timer = null;
      const flush = () => { timer = null; if (!pending.length) return; const lines = pending; pending = []; emit(id, { kind: 'log', lines, build: view(b) }); };
      run(c.file, c.args, {
        cwd, env: childEnv(), detached: platform !== 'win32', // own process group, so Stop ends the compiler processes too
        onChild: (ch) => { b.child = ch; },
        onLine: (l) => {
          const s = b.reader.feed(l);
          if (!s) return;
          b.log.push(s.slice(0, 2000)); if (b.log.length > MAX_LOG) b.log.splice(0, b.log.length - MAX_LOG);
          pending.push(s.slice(0, 2000)); timer ??= setTimeout(flush, 120);
        },
      }).then(async (r) => {
        clearTimeout(timer); flush();
        b.running = false; b.child = null; b.ok = r.code === 0 && !b.stopped; b.ms = now() - b.startedAt; last = { ok: b.ok, stopped: !!b.stopped };
        if (r.error) b.log.push(r.error);
        b.reader.finish(b.ok);
        emit(id, { kind: 'done', build: view(b) });
        if (mon && !b.stopped) await api.monitorStart(id, { targetId: mon.targetId, port: mon.port, baud: mon.baud }).catch(() => {});
        if (action !== 'clean' && (b.ok || b.reader.report.compiler)) await compilerDetails(p, b, cwd, tl);
      }).catch(() => { /* the panel already shows the end of the build */ });
      return { ok: true };
    },
    isBusy: () => [...builds.values()].some((b) => b.running),
    lastResult: () => last,
    stop(id) {
      const b = builds.get(id);
      if (b?.running) { b.stopped = true; if (b.child) kill(b.child); }
      return { ok: true };
    },
    async monitorStart(id, { targetId, port, baud } = {}) {
      const p = need(id);
      if (!PORT_RE.test(port ?? '')) throw new TypeError('invalid port');
      const speed = Number.isInteger(baud) && baud >= 300 && baud <= 4000000 ? baud : 115200;
      const { t, cwd } = targetOf(p, targetId);
      const tl = tools();
      const usePio = tl.platformio && (t.kind === 'pio' || !tl.arduino);
      if (!usePio && !tl.arduino) return { ok: false, error: 'no-tool' };
      await api.monitorStop(id);
      let pty;
      try {
        const spawn = await ptyFn();
        pty = usePio ? spawn(tl.platformio, ['device', 'monitor', '--port', port, '--baud', String(speed), '--no-reconnect'], { name: 'xterm', cols: 200, rows: 30, cwd, env: childEnv() })
          : spawn(tl.arduino, ['monitor', '--port', port, '--config', `baudrate=${speed}`], { name: 'xterm', cols: 200, rows: 30, cwd, env: childEnv() });
      } catch (e) { return { ok: false, error: 'start-failed', message: String(e?.message ?? e) }; }
      const m = { pty, port, baud: speed, buf: '', targetId };
      monitors.set(id, m);
      pty.onData((d) => {
        const text = String(d).replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '');
        m.buf = (m.buf + text).slice(-MAX_SERIAL);
        emit(id, { kind: 'serial', text });
      });
      pty.onExit(() => { if (monitors.get(id) === m) monitors.delete(id); emit(id, { kind: 'monitor', monitor: monitors.get(id) ? { port, baud: speed } : null }); });
      emit(id, { kind: 'monitor', monitor: { port, baud: speed } });
      return { ok: true };
    },
    monitorInput(id, text) {
      const m = monitors.get(id);
      if (!m || typeof text !== 'string' || text.length > 2000) return { ok: false };
      try { m.pty.write(text + '\r\n'); return { ok: true }; } catch { return { ok: false }; }
    },
    /** Resolves when the port is free again (max 3 s). */
    monitorStop(id) {
      const m = monitors.get(id);
      if (!m) return Promise.resolve({ ok: true });
      monitors.delete(id);
      return new Promise((resolve) => {
        const t = setTimeout(() => resolve({ ok: true }), 3000);
        m.pty.onExit(() => { clearTimeout(t); resolve({ ok: true }); });
        try { m.pty.kill(); } catch { clearTimeout(t); resolve({ ok: true }); }
      });
    },
    /** Switched off in Settings: nothing keeps running. */
    stopAll() { for (const id of builds.keys()) api.stop(id); for (const id of [...monitors.keys()]) api.monitorStop(id); },
    dispose() { api.stopAll(); },
  };
  return api;
}

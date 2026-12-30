// Embedded development (Arduino / PlatformIO): pure parsing shared by main, renderer and tests. No fs, no processes.
// The compiler, linker and memory shown in the panel come from the real (verbose) build output, not from guesses about the board.

export const STAGES = Object.freeze(['compile', 'link', 'image', 'upload']);
const MAX_DIAGNOSTICS = 100;
const MAX_COMMAND = 12000;

/** Is this file the root of a firmware project? */
export const isFirmwareRoot = (name) => name === 'platformio.ini' || /\.ino$/i.test(name);

/** platformio.ini -> { envs:[{env, board, platform, framework, monitorSpeed, uploadPort}], defaults:[env] }. Follows [env] and `extends`. */
export function parsePlatformioIni(text) {
  const sections = new Map();
  let cur = null;
  let key = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (/^\s*[;#]/.test(raw) || !raw.trim()) continue;
    const line = raw.replace(/\s+;.*$/, '');
    const sec = line.match(/^\[([^\]]+)\]\s*$/);
    if (sec) { cur = {}; key = null; sections.set(sec[1].trim(), cur); continue; }
    if (!cur) continue;
    if (/^\s/.test(raw) && key) { cur[key] = (cur[key] ? cur[key] + '\n' : '') + line.trim(); continue; }
    const i = line.indexOf('=');
    if (i < 0) continue;
    key = line.slice(0, i).trim();
    cur[key] = line.slice(i + 1).trim();
  }
  const list = (v) => String(v || '').split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  const resolve = (name, seen = new Set()) => {
    if (seen.has(name)) return {};
    seen.add(name);
    const own = sections.get(name) || {};
    return Object.assign({}, ...list(own.extends).map((b) => resolve(b, seen)), own);
  };
  // ${section.key} references
  const expand = (v, depth = 0) => (typeof v !== 'string' || depth > 5 ? v : v.replace(/\$\{([^}.]+(?::[^}.]+)?)\.([^}]+)\}/g, (m, s, k) => {
    const x = (sections.get(s) || {})[k];
    return x === undefined ? m : expand(x, depth + 1);
  }));
  const base = sections.get('env') || {};
  const envs = [...sections.keys()].filter((s) => s.startsWith('env:')).map((s) => {
    const o = { ...base, ...resolve(s) };
    const g = (k) => { const v = expand(o[k]); return typeof v === 'string' && v ? v : null; };
    return { env: s.slice(4), board: g('board'), platform: g('platform'), framework: list(g('framework')).join(', ') || null, monitorSpeed: Number(g('monitor_speed')) || null, uploadPort: g('upload_port') || g('monitor_port') };
  });
  const defaults = list((sections.get('platformio') || {}).default_envs).filter((e) => envs.some((x) => x.env === e));
  return { envs, defaults };
}

/** default_fqbn / default_port of an Arduino sketch.yaml. */
export function parseSketchYaml(text) {
  const g = (k) => { const m = String(text || '').match(new RegExp('^' + k + ':\\s*["\']?([^"\'\\r\\n#]+)', 'm')); return m ? m[1].trim() : null; };
  return { fqbn: g('default_fqbn'), port: g('default_port') };
}

/** Split a command line like a shell would (double and single quotes; backslashes stay: they are Windows paths). */
export function splitCommand(line) {
  const out = [];
  let cur = '';
  let q = '';
  let had = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && line[i + 1] === '"') { cur += '"'; i++; } else if (q) { if (c === q) q = ''; else cur += c; } else if (c === '"' || c === "'") { q = c; had = true; } else if (c === ' ' || c === '\t') { if (cur || had) out.push(cur); cur = ''; had = false; } else cur += c;
  }
  if (cur || had) out.push(cur);
  return out;
}

const baseName = (p) => String(p).split(/[\\/]/).pop();
const TOOL_RE = /^(?:[\w.+-]+-)?(gcc-ar|gcc-ranlib|gcc|g\+\+|c\+\+|clang\+\+|clang|ar|ranlib|objcopy|size|ld)(?:-[\d.]+)?(?:\.exe)?$/i;

/** One tool invocation in the build output -> { kind:'compile'|'link'|'archive'|'image'|'size', tool, args, source?, output? } or null. */
export function classifyCommand(line) {
  const head = line.match(/^\s*(?:"([^"]+)"|(\S+))\s/);
  if (!head) return null;
  const tool = head[1] || head[2];
  const base = baseName(tool);
  if (/^esptool(\.py|\.exe)?$/i.test(base) || (/python/i.test(base) && /esptool(\.py)?["']?\s.*elf2image/i.test(line))) return /elf2image/.test(line) ? { kind: 'image', tool: 'esptool', args: [] } : null;
  const m = base.match(TOOL_RE);
  if (!m) return null;
  const args = splitCommand(line.trim()).slice(1);
  if (args.length === 1 && args[0].startsWith('@')) return { kind: 'tempfile', tool, args }; // the real command was printed on the line before
  const at = args.indexOf('-o');
  const output = at >= 0 ? args[at + 1] : null;
  const k = m[1].toLowerCase();
  if (k === 'size') return { kind: 'size', tool, args };
  if (k === 'objcopy') return { kind: 'image', tool, args };
  if (/ar$|ranlib$/.test(k)) return { kind: 'archive', tool, args };
  if (args.includes('-c')) return { kind: 'compile', tool, args, output, source: [...args].reverse().find((a) => /\.(c|cc|cpp|cxx|s|ino)$/i.test(a)) || null };
  if (output && /\.elf$/i.test(output)) return { kind: 'link', tool, args, output };
  return null;
}

/** What the linker was told: scripts, libraries, map file, garbage collection. */
export function describeLink(args) {
  const scripts = [];
  const libs = [];
  let map = null;
  args.forEach((a, i) => {
    if (a === '-T' && args[i + 1]) scripts.push(baseName(args[i + 1]));
    else if (/^-T.+/.test(a) && !/^-T(text|data|bss)/.test(a)) scripts.push(baseName(a.slice(2)));
    else if (/^-Wl,.*-T,?(.+\.ld)/.test(a)) scripts.push(baseName(a.match(/-T,?(.+\.ld)/)[1]));
    else if (/^-l.+/.test(a)) libs.push(a.slice(2));
    else if (/-Map[=,]/.test(a)) map = a.replace(/^.*-Map[=,]/, '');
  });
  return { scripts: [...new Set(scripts)], libs: [...new Set(libs)], map, gcSections: args.some((a) => /--gc-sections/.test(a)) };
}

const DIAG_RE = /^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning):\s*(.*)$/;
const LINK_RES = [/undefined reference to/, /multiple definition of/, /region [`'"]?\S+ overflowed by/, /will not fit in region/, /cannot find -l/];

/** A compiler / linker message -> { severity, file, line, col, message, stage } or null. */
export function parseDiagnostic(line) {
  const d = line.match(DIAG_RE);
  if (d) return { severity: d[4] === 'warning' ? 'warning' : 'error', file: d[1].trim(), line: Number(d[2]), col: d[3] ? Number(d[3]) : null, message: d[5].trim(), stage: 'compile' };
  if (LINK_RES.some((r) => r.test(line))) {
    const text = line.replace(/^\S*?ld(\.bfd)?(\.exe)?:\s*/, '');
    const src = text.match(/^((?:[A-Za-z]:)?[^:]+?\.(?:c|cc|cpp|cxx|ino|h|hpp|S)):(\d+):/);
    return { severity: 'error', file: src ? src[1] : null, line: src ? Number(src[2]) : null, col: null, message: text.slice(text.search(/undefined reference|multiple definition|region|cannot find|\S+ will not fit/)).trim(), stage: 'link' };
  }
  return null;
}

/** Fresh build report (also what the panel renders before the first line arrives). */
export function newReport(extra = {}) {
  return { stage: null, stages: { compile: 'idle', link: 'idle', image: 'idle', upload: 'idle' }, compiled: 0, compiler: null, linker: null, compileCommand: '', linkCommand: '', memory: { flash: null, ram: null }, diagnostics: [], errors: 0, warnings: 0, ...extra };
}

/**
 * Reads build output line by line into a report. feed(line) -> the line to show (long tool invocations become "Compile main.cpp"), '' to hide it.
 * finish(ok) closes the stages.
 */
export function createBuildReader({ root = '' } = {}) {
  const r = newReport();
  const base = root.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase() + '/';
  /** Linker messages name files by full path: make them relative to the firmware folder so they can be opened. */
  const relative = (f) => { const x = f && f.replace(/\\/g, '/'); return x && base.length > 1 && x.toLowerCase().startsWith(base) ? x.slice(base.length) : f; };
  const enter = (stage) => {
    if (r.stage === stage) return;
    if (r.stage && STAGES.indexOf(stage) < STAGES.indexOf(r.stage)) return; // a late compile line never moves the build backwards
    for (const s of STAGES) if (s !== stage && r.stages[s] === 'running') r.stages[s] = 'done';
    r.stage = stage;
    r.stages[stage] = 'running';
  };
  const seen = new Set();
  let ownSource = false; // the compile command shown is the one of the project's own code, not of the framework
  function feed(raw) {
    const line = String(raw).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+$/, '');
    const cmd = classifyCommand(line);
    if (cmd) {
      if (cmd.kind === 'compile') {
        enter('compile'); r.compiled++;
        const own = /(^|[\\/])(src|sketch)[\\/][^\\/]+$/i.test(cmd.source || '') && !/packages|libraries|framework/i.test(cmd.source);
        if (!r.compiler || (own && !ownSource)) {
          ownSource = own; r.compiler = { path: cmd.tool, name: baseName(cmd.tool).replace(/\.exe$/i, ''), version: r.compiler?.version ?? null }; r.compileCommand = line.slice(0, MAX_COMMAND); }
        return cmd.source ? 'Compile ' + baseName(cmd.source) : 'Compile';
      }
      if (cmd.kind === 'link') { enter('link'); r.linker = { path: cmd.tool, name: baseName(cmd.tool).replace(/\.exe$/i, ''), output: cmd.output, ...describeLink(cmd.args) }; r.linkCommand = line.slice(0, MAX_COMMAND); return 'Link ' + baseName(cmd.output); }
      // (the boot loader image is made before the code is compiled: only the one after linking is the firmware)
      if (cmd.kind === 'image') { if (r.linker || /firmware/i.test(line)) { enter('image'); return 'Create firmware image'; } return ''; }
      return '';
    }
    // noise of the verbose mode: temp-file notices, internal calls and the per-section size table
    if (/^Using tempfile /.test(line) || /^(<lambda>|MethodWrapper)\(/.test(line) || /^\S+\s+\d+\s+\d+$/.test(line) || /^(section\s+size\s+addr|Total\s+\d+)/.test(line)) return '';
    if (/^\s*"[^"]*python[^"]*"\s/i.test(line)) return '';
    const pio = line.match(/^(RAM|Flash):\s+\[.*?\]\s+[\d.]+%\s+\(used (\d+) bytes from (\d+) bytes\)/);
    if (pio) r.memory[pio[1] === 'RAM' ? 'ram' : 'flash'] = { used: Number(pio[2]), max: Number(pio[3]) };
    const fl = line.match(/^Sketch uses (\d+) bytes.*Maximum is (\d+) bytes/);
    if (fl) r.memory.flash = { used: Number(fl[1]), max: Number(fl[2]) };
    const ra = line.match(/^Global variables use (\d+) bytes.*Maximum is (\d+) bytes/);
    if (ra) r.memory.ram = { used: Number(ra[1]), max: Number(ra[2]) };
    if (/^(Configuring upload protocol|Looking for upload port|Uploading |Serial port |avrdude)/.test(line)) enter('upload');
    const d = parseDiagnostic(line);
    if (d) {
      d.file = relative(d.file);
      // The linker reports one missing symbol twice (object file, then source line): keep the one with the line.
      const twin = d.stage === 'link' ? r.diagnostics.findIndex((x) => x.stage === 'link' && x.message === d.message && (!x.file || !d.file)) : -1;
      if (twin >= 0) { if (d.file) r.diagnostics[twin] = d; return line; }
      const k = [d.file, d.line, d.message].join('|');
      if (!seen.has(k)) {
        seen.add(k);
        if (d.severity === 'error') r.errors++; else r.warnings++;
        if (r.diagnostics.length < MAX_DIAGNOSTICS) r.diagnostics.push(d);
        if (d.stage === 'link') enter('link');
      }
    }
    return line;
  }
  function finish(ok) {
    for (const s of STAGES) if (r.stages[s] === 'running') r.stages[s] = ok ? 'done' : 'error';
    if (!ok && !r.stage) { r.stage = 'compile'; r.stages.compile = 'error'; }
    return r;
  }
  return { report: r, feed, finish };
}

export const pct = (m) => (m && m.max ? Math.round((m.used / m.max) * 1000) / 10 : null);

/** One paragraph about the hardware and toolchain, put in front of every request to the agent. */
export function describeTarget(target, report) {
  const bits = [`Firmware project: ${target.kind === 'pio' ? 'PlatformIO' : 'Arduino'} in "${target.dir || '.'}"${target.env ? ', environment ' + target.env : ''}.`];
  if (target.board) bits.push(`Board: ${target.board}${target.platform ? ` (platform ${target.platform})` : ''}${target.framework ? `, framework ${target.framework}` : ''}.`);
  if (report?.compiler) bits.push(`Compiler: ${report.compiler.name}${report.compiler.version ? ' ' + report.compiler.version : ''}.`);
  for (const [k, label] of [['flash', 'Flash'], ['ram', 'RAM']]) { const m = report?.memory?.[k]; if (m) bits.push(`${label}: ${m.used} of ${m.max} bytes (${pct(m)}%).`); }
  return bits.join(' ');
}

const RULES = 'Do not upload to the board and do not change the board, environment or pins unless that is the cause. FlowState runs the build itself after your change.';

/** The message sent to the agent for a panel button. kind: 'fix' | 'memory' | 'explain' | 'serial'. */
export function embeddedPrompt(kind, { target, report, log = [], serial = '' }) {
  const head = describeTarget(target, report);
  if (kind === 'fix') {
    const errs = (report?.diagnostics || []).filter((d) => d.severity === 'error').slice(0, 15).map((d) => `- ${d.file ? `${d.file}${d.line ? ':' + d.line : ''}${d.col ? ':' + d.col : ''}: ` : ''}${d.message}`);
    const tail = log.filter((l) => l && !/^Compile /.test(l)).slice(-40).join('\n').slice(-5000);
    return `The firmware does not build. Find the cause and fix it in the code or project configuration.\n\n${head}\n\n${errs.length ? 'Errors:\n' + errs.join('\n') + '\n\n' : ''}End of the build output:\n\`\`\`\n${tail}\n\`\`\`\n\n${RULES}`;
  }
  if (kind === 'memory') return `Reduce the memory this firmware uses without changing what it does. Look for large buffers, strings that can stay in flash, unused libraries and build flags. Tell me what each change saves.\n\n${head}\n\n${RULES}`;
  if (kind === 'serial') return `This is the output of the board's serial monitor. Explain what it shows and find the cause of any crash, reset or error in the code.\n\n${head}\n\n\`\`\`\n${String(serial).slice(-6000)}\n\`\`\`\n\nDo not change files yet: explain first and propose the fix.`;
  const l = report?.linker;
  return `Explain this firmware build in plain words: what the compiler and the linker did, what the memory figures mean for this board, and anything worth improving. Do not change files.\n\n${head}${l ? `\nLinker: ${l.name}, scripts ${l.scripts.join(', ') || 'default'}, ${l.libs.length} libraries.` : ''}${report?.compileCommand ? `\n\nCompile command:\n\`\`\`\n${report.compileCommand.slice(0, 2500)}\n\`\`\`` : ''}`;
}

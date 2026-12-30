// Status badges for the icon next to the clock and the Windows taskbar button. Drawn in code (no image files); each state has its own symbol,
// not only its own colour. Pure: returns BGRA pixels (premultiplied), the format nativeImage uses.
export const STATES = Object.freeze(['asking', 'building', 'working', 'failed', 'done', 'standby']); // most important first
const COLOR = { asking: [245, 165, 36], building: [150, 100, 235], working: [45, 125, 235], failed: [220, 55, 50], done: [35, 160, 80], standby: [120, 124, 132] };
const DARK = [25, 18, 0];
const SS = 4;

const seg = (x, y, x0, y0, x1, y1) => { const dx = x1 - x0; const dy = y1 - y0; const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(x - x0 - t * dx, y - y0 - t * dy); };
const box = (x, y, r) => Math.abs(x) <= r && Math.abs(y) <= r;
/** Symbols in a circle of radius 1 around (0,0), y down. */
const GLYPH = {
  working: (x, y) => x >= -0.3 && x <= 0.58 && Math.abs(y) <= 0.55 * (1 - (x + 0.3) / 0.88), // play
  asking: (x, y) => { // question mark
    const r = Math.hypot(x, y + 0.24); const a = Math.atan2(y + 0.24, x);
    return (Math.abs(r - 0.32) <= 0.12 && (a <= 0.75 || a >= 2.95)) || seg(x, y, 0.2, 0, 0, 0.24) <= 0.12 || Math.hypot(x, y - 0.6) <= 0.15;
  },
  building: (x, y) => (box(x, y, 0.42) && !box(x, y, 0.17)) || [-0.24, 0.24].some((p) => (Math.abs(x - p) <= 0.08 && Math.abs(y) <= 0.68 && Math.abs(y) > 0.4) || (Math.abs(y - p) <= 0.08 && Math.abs(x) <= 0.68 && Math.abs(x) > 0.4)), // chip
  done: (x, y) => Math.min(seg(x, y, -0.45, 0.05, -0.12, 0.38), seg(x, y, -0.12, 0.38, 0.48, -0.32)) <= 0.14, // check
  failed: (x, y) => Math.min(seg(x, y, -0.36, -0.36, 0.36, 0.36), seg(x, y, -0.36, 0.36, 0.36, -0.36)) <= 0.14, // cross
  standby: (x, y) => Math.abs(Math.abs(x) - 0.24) <= 0.12 && Math.abs(y) <= 0.42, // pause
};

/** Badge over an optional base picture. size in px, base = BGRA pixels of the same size or null (badge alone, filling the picture). */
export function drawStatus(state, size, base = null) {
  const out = Buffer.alloc(size * size * 4);
  if (base) Buffer.from(base).copy(out, 0, 0, out.length);
  const glyph = GLYPH[state];
  if (!glyph) return out;
  const r = base ? size * 0.33 : size * 0.48;
  const c = base ? size - r : size / 2; // bottom-right corner over the app icon
  const gap = base ? r + size * 0.05 : r; // a clear ring separates the badge from the icon
  const fill = COLOR[state]; const ink = state === 'asking' ? DARK : [255, 255, 255];
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    let ring = 0; let disc = 0; let mark = 0;
    for (let k = 0; k < SS * SS; k++) {
      const x = i + ((k % SS) + 0.5) / SS - c; const y = j + (Math.floor(k / SS) + 0.5) / SS - c; const d = Math.hypot(x, y);
      if (d <= gap) ring++;
      if (d <= r) { disc++; if (glyph(x / r, y / r)) mark++; }
    }
    if (!ring) continue;
    const n = SS * SS; const o = (j * size + i) * 4; const keep = 1 - ring / n;
    for (let ch = 0; ch < 3; ch++) out[o + ch] = Math.round(out[o + ch] * keep + (fill[2 - ch] * (disc - mark) + ink[2 - ch] * mark) / n);
    out[o + 3] = Math.round(out[o + 3] * keep + (disc / n) * 255);
  }
  return out;
}

/** What each project's agent needs or did, and the one state to show. seen() = the user looked at the window. */
export function createStatusTracker() {
  const recs = new Map(); // projectId -> { startedAt, question, approval, end }
  let extra = null; // result of a firmware build
  const rec = (id) => { if (!recs.has(id)) recs.set(id, { startedAt: null, question: false, approval: false, end: null }); return recs.get(id); };
  return {
    event(id, ev, focused) {
      if (!ev) return;
      const r = rec(id);
      if (ev.type === 'question' && ev.live) r.question = true;
      else if (ev.type === 'question-answered') r.question = false;
      else if (ev.type === 'permission-denied') r.approval = true;
      else if (ev.type === 'result' || (ev.type === 'error' && ev.kind !== 'parse')) {
        r.question = false;
        r.end = focused || ev.stopped ? null : ev.type === 'error' || ev.ok === false ? 'failed' : 'done';
        if (focused || ev.stopped) r.approval = false;
      }
    },
    buildEnded(ok, focused) { extra = focused ? null : ok ? 'done' : 'failed'; },
    seen() { extra = null; for (const r of recs.values()) { r.end = null; r.approval = false; } },
    /** running = [{projectId, startedAt}] */
    state(running, building) {
      const now = new Set();
      for (const t of running) {
        now.add(t.projectId);
        const r = rec(t.projectId);
        if (t.state !== 'committing' && r.startedAt !== t.startedAt) Object.assign(r, { startedAt: t.startedAt, approval: false, end: null }); // a new turn
      }
      const all = [...recs.entries()];
      if (all.some(([id, r]) => (now.has(id) ? r.question : r.approval))) return 'asking';
      if (building) return 'building';
      if (now.size) return 'working';
      const ends = [extra, ...all.map(([, r]) => r.end)];
      return ends.includes('failed') ? 'failed' : ends.includes('done') ? 'done' : 'standby';
    },
  };
}

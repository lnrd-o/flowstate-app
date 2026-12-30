// Matching and ordering for the command palette and the model search (pure, no DOM).

const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Every word of the query must appear in the text (any order, accents and case ignored). -> score (lower = better) or -1. */
export function matchScore(query, text) {
  const q = fold(query).split(/\s+/).filter(Boolean);
  if (!q.length) return 0;
  const hay = fold(text);
  let score = 0;
  for (const w of q) {
    const i = hay.indexOf(w);
    if (i < 0) return -1;
    score += i === 0 ? 0 : /[\s/:._-]/.test(hay[i - 1]) ? 1 : 3; // start of the text, start of a word, inside a word
  }
  return score;
}

/** Items matching the query, best first, original order kept for ties. textOf(item) -> searchable text. */
export function filterItems(items, query, textOf) {
  return items.map((it, i) => ({ it, i, s: matchScore(query, textOf(it)) })).filter((x) => x.s >= 0).sort((a, b) => a.s - b.s || a.i - b.i).map((x) => x.it);
}

export const MAX_RECENT = 4;
/** Recently used models, newest first: [{agent, model|null}] without duplicates. */
export function pushRecent(list, entry) {
  const clean = (Array.isArray(list) ? list : []).filter((r) => r && typeof r.agent === 'string' && !(r.agent === entry.agent && (r.model || null) === (entry.model || null)));
  return [{ agent: entry.agent, model: entry.model || null }, ...clean].slice(0, MAX_RECENT + 1);
}

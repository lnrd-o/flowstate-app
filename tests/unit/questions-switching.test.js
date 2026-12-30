// Questions from the agent (live answers), switching agent / model, palette search and themes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeAdapter, PROMPT_ONLY_TOOLS } from '../../src/main/agents/claude.js';
import { modelFitsAgent } from '../../src/main/agents/model-spec.js';
import { writeJsonAtomic } from '../../src/main/settings.js';
import { createProjects } from '../../src/main/projects.js';
import { normalizeQuestions } from '../../src/shared/events.js';
import { THEMES, isTheme, themeKey } from '../../src/shared/themes.js';
import { createChatState, reduceEvent, addUserMessage, answersText, pendingQuestion } from '../../src/renderer/lib/events.js';
import { filterItems, matchScore, pushRecent, MAX_RECENT } from '../../src/renderer/lib/quick-match.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const fake = path.join(here, '..', 'fixtures', 'fake-agent.js');
const Q = [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }];

test('claude args: only interactive turns can ask questions', () => {
  const a = new ClaudeAdapter();
  assert.ok(!a.buildArgs({ mode: 'default' }).includes('--permission-prompt-tool'));
  const args = a.buildArgs({ mode: 'default', interactive: true });
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio');
  for (const x of PROMPT_ONLY_TOOLS) assert.equal(args[args.indexOf(x) - 1], '--disallowedTools');
});

async function runAsk(reply) {
  const a = new ClaudeAdapter();
  const events = [];
  process.env.FAKE_ASK = '1';
  let run;
  try {
    run = a.run({ launcher: { command: process.execPath, baseArgs: [fake, '--style', 'claude'] }, project: { id: 'p', path: os.tmpdir(), mode: 'default', interactive: true }, text: 'hi',
      emit: (e) => { events.push(e); if (e.type === 'question') setImmediate(() => { run.first = run.answer('q1', reply); run.second = run.answer('q1', reply); run.unknown = run.answer('zz', reply); }); } });
  } finally { delete process.env.FAKE_ASK; }
  await run.done;
  return { events, run, replies: JSON.parse(events.find((e) => e.type === 'text').text) };
}

test('live question: the answer goes back into the running turn; other prompts are refused and reported', async () => {
  const { events, run, replies } = await runAsk([{ question: 'Which colour?', choices: ['Blue'] }]);
  assert.deepEqual([run.first, run.second, run.unknown], [true, false, false]);
  const w = replies.find((r) => r.request_id === 'r1').response;
  assert.equal(w.behavior, 'deny');
  assert.match(w.message, /haven't granted it yet/);
  assert.ok(events.some((e) => e.type === 'permission-denied' && e.id === 'w1'));
  const q = replies.find((r) => r.request_id === 'r2').response;
  assert.equal(q.behavior, 'allow');
  assert.deepEqual(q.updatedInput.answers, { 'Which colour?': 'Blue' });
  assert.equal(events.find((e) => e.type === 'question').live, true);
  assert.deepEqual(events.find((e) => e.type === 'question-answered').answers[0].choices, ['Blue']);
  assert.equal(events.filter((e) => e.type === 'result').length, 1);
});

test('skipping a question refuses it politely and the turn goes on', async () => {
  const { replies } = await runAsk([]);
  const q = replies.find((r) => r.request_id === 'r2').response;
  assert.equal(q.behavior, 'deny');
  assert.match(q.message, /skipped/);
});

test('reducer: question becomes live, is answered, and stops being live when the turn ends', () => {
  let s = addUserMessage(createChatState(), 'hi');
  s = reduceEvent(s, { type: 'question', id: 'q1', questions: Q });
  s = reduceEvent(s, { type: 'question', id: 'q1', questions: Q, live: true });
  assert.equal(s.messages.filter((m) => m.role === 'question').length, 1);
  assert.equal(pendingQuestion(s).live, true);
  const ended = reduceEvent(s, { type: 'result', ok: true, text: '' });
  assert.equal(pendingQuestion(ended).live, false);
  const answered = reduceEvent(s, { type: 'question-answered', id: 'q1', answers: [{ question: 'Which colour?', choices: ['Red'] }] });
  assert.equal(pendingQuestion(answered), null);
  assert.equal(pendingQuestion(addUserMessage(ended, 'red please')), null);
  assert.match(answersText([{ question: 'Which colour?', header: 'Colour', choices: ['Red', 'Blue'] }]), /Colour: Red, Blue/);
});

test('normalizeQuestions ignores broken input', () => {
  for (const bad of [null, {}, { questions: 'x' }, { questions: [null, {}] }]) assert.deepEqual(normalizeQuestions(bad), []);
});

test('switching agent: fresh session, and each agent gets its last model back (also after a restart)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-switch-'));
  const reg = createProjects({ dir });
  const p = reg.add({ name: 'x', path: dir, agent: 'claude' });
  reg.update(p.id, { model: 'claude-opus-5-6', sessionId: 's1' });
  let u = reg.update(p.id, { agent: 'opencode' }) ?? reg.get(p.id);
  u = reg.get(p.id);
  assert.equal(u.model, null);
  assert.equal(u.sessionId, null);
  reg.update(p.id, { model: 'opencode-go/glm' });
  createProjects({ dir }).update(p.id, { agent: 'claude' });
  const again = createProjects({ dir }).get(p.id);
  assert.equal(again.model, 'claude-opus-5-6');
  assert.equal(again.agentModels.opencode, 'opencode-go/glm');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a save that Windows blocks for a moment is tried again; other errors are not hidden', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-save-'));
  const file = path.join(dir, 'a.json');
  let n = 0;
  const fail = (code, times) => ({ ...fs, renameSync: (a, b) => { if (n++ < times) throw Object.assign(new Error(code), { code }); fs.renameSync(a, b); } });
  writeJsonAtomic(file, { x: 1 }, fail('EPERM', 2));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).x, 1);
  n = 0;
  assert.throws(() => writeJsonAtomic(file, { x: 2 }, fail('ENOSPC', 1)), /ENOSPC/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('modelFitsAgent: provider/model ids are for opencode only', () => {
  assert.ok(modelFitsAgent('opencode/x', 'opencode'));
  assert.ok(!modelFitsAgent('opencode/x', 'claude'));
  assert.ok(!modelFitsAgent('claude-opus-5-6', 'opencode'));
  assert.ok(modelFitsAgent(null, 'opencode'));
});

test('quick match: words in any order, accents ignored, best first; recent list has no duplicates', () => {
  assert.equal(matchScore('zzz', 'Opus'), -1);
  assert.ok(matchScore('opus claude', 'Claude Opus') >= 0);
  assert.ok(matchScore('oceano', 'Oc\u00e9ano') === 0);
  assert.deepEqual(filterItems(['my opus', 'Opus', 'xopus'], 'opus', (x) => x), ['Opus', 'my opus', 'xopus']);
  let r = [];
  for (const m of ['a', 'b', 'a', 'c', 'd', 'e', 'f']) r = pushRecent(r, { agent: 'claude', model: m });
  assert.deepEqual(r.map((x) => x.model), ['f', 'e', 'd', 'c', 'a']);
  assert.equal(r.length, MAX_RECENT + 1);
});

test('themes: every id has colours, labels in both languages and a preview; text is readable', () => {
  const css = ['tokens', 'theme-gold', 'theme-extra'].map((f) => fs.readFileSync(path.join(root, 'src/renderer/styles', f + '.css'), 'utf8')).join('\n');
  const phase8 = fs.readFileSync(path.join(root, 'src/renderer/styles/phase8.css'), 'utf8');
  const lum = (hex) => { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  for (const id of THEMES) {
    for (const l of ['en', 'es']) { const j = JSON.parse(fs.readFileSync(path.join(root, `src/renderer/i18n/${l}.json`), 'utf8')); assert.ok(j.settings[themeKey(id)] && j.menu[themeKey(id)], id + ' ' + l); }
    assert.ok(phase8.includes('.wt-prev--' + id), 'preview ' + id);
    const m = css.match(new RegExp(`\\[data-theme="${id}"\\][^{]*\\{([^}]*)\\}`));
    assert.ok(m, 'css ' + id);
    if (['dark', 'light', 'gold'].includes(id)) continue;
    const v = (n) => m[1].match(new RegExp(`--${n}:\\s*(#[0-9a-f]{6})`))[1];
    for (const bg of ['bg', 'bg-panel', 'bg-card', 'bg-elev']) for (const fg of ['text', 'text-2', 'text-3', 'accent-text']) assert.ok(ratio(v(fg), v(bg)) >= 4.5, `${id} ${fg} on ${bg}: ${ratio(v(fg), v(bg)).toFixed(2)}`);
    assert.ok(ratio(v('on-accent'), v('accent-btn')) >= 4.5, id + ' button');
  }
  assert.ok(!isTheme('nope'));
});

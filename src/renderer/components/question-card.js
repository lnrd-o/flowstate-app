// Question card: the agent asks the user something (Claude's AskUserQuestion). While the agent waits (msg.live) the answer goes straight
// back into the running turn; otherwise it is sent as the next message. Also the bar above the composer that points at a waiting question.
import { h, icon, nextId } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { activeProject } from '../lib/store.js';
import { pendingQuestion } from '../lib/events.js';
import { agentIcon } from './agent-icon.js';

/** buildQuestionCard({ onAnswer(msg, answers) }) -> { el, update(msg, ctx) }. answers = [{question, header, choices}] ([] = skipped). */
export function buildQuestionCard({ onAnswer }) {
  const el = h('section', { class: 'question-card', attrs: { role: 'group', tabindex: '-1' } });
  let msg = null;
  let picks = []; // per question: { set: Set<label>, other: string }
  let built = '';
  let submit = null;

  const choicesOf = (i) => {
    const p = picks[i];
    const other = p.other.trim();
    return [...p.set, ...(other ? [other] : [])];
  };
  const complete = () => msg.questions.every((_q, i) => choicesOf(i).length > 0);
  const send = (skip) => {
    if (msg.status !== 'pending' || (!skip && !complete())) return;
    onAnswer(msg, skip ? [] : msg.questions.map((q, i) => ({ question: q.question, header: q.header, choices: choicesOf(i) })));
  };

  function questionBlock(q, i) {
    const qid = nextId('q');
    const inputs = [];
    const other = h('input', { class: 'input question-card__other', type: 'text', value: picks[i].other, attrs: { maxlength: '2000', 'aria-label': t('question.other') }, placeholder: q.options.length ? t('question.otherHint') : t('question.typeHint') });
    const sync = () => {
      for (const { input, label, row } of inputs) { input.checked = picks[i].set.has(label); row.classList.toggle('is-on', input.checked); }
      submit.disabled = !complete();
    };
    const opts = q.options.map((o, n) => {
      const input = h('input', { type: q.multiSelect ? 'checkbox' : 'radio', attrs: { name: qid } });
      const row = h('label', { class: 'question-card__opt' }, input,
        h('span', { class: 'question-card__opt-main' }, h('span', { class: 'question-card__opt-label', text: o.label }),
          o.description ? h('span', { class: 'question-card__opt-desc', text: o.description }) : null),
        msg.questions.length === 1 && n < 9 ? h('kbd', { class: 'question-card__key', attrs: { 'aria-hidden': 'true' }, text: String(n + 1) }) : null);
      input.addEventListener('change', () => {
        const p = picks[i];
        if (q.multiSelect) { if (input.checked) p.set.add(o.label); else p.set.delete(o.label); } else { p.set = new Set([o.label]); p.other = ''; other.value = ''; }
        sync();
      });
      inputs.push({ input, label: o.label, row });
      return row;
    });
    other.addEventListener('input', () => { picks[i].other = other.value; if (!q.multiSelect && other.value.trim()) picks[i].set.clear(); sync(); });
    other.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send(false); } });
    return h('div', { class: 'question-card__q', attrs: { role: q.multiSelect ? 'group' : 'radiogroup', 'aria-labelledby': qid } },
      h('div', { class: 'question-card__text', id: qid }, q.header ? h('span', { class: 'badge badge--muted', text: q.header }) : null, h('span', { text: q.question })),
      q.multiSelect ? h('div', { class: 'xs faint', text: t('question.multi') }) : null,
      ...opts, other);
  }

  // 1-9 pick an option of a single question while the card (not its text box) has the focus.
  el.addEventListener('keydown', (e) => {
    if (!msg || msg.status !== 'pending' || msg.questions.length !== 1 || e.ctrlKey || e.metaKey || e.altKey || (e.target.matches && e.target.matches('input[type=text]'))) return;
    if (/^[1-9]$/.test(e.key)) { const b = el.querySelectorAll('.question-card__opt input')[Number(e.key) - 1]; if (b) { e.preventDefault(); b.focus(); b.click(); } } else if (e.key === 'Enter' && e.target.type !== 'submit' && e.target.tagName !== 'BUTTON') { e.preventDefault(); send(false); }
  });

  function update(m, ctx) {
    msg = m;
    const name = m.agent ? t('agent.' + m.agent) : (ctx && ctx.agentName) || '';
    const key = JSON.stringify([m.id, m.status, m.live, m.questions, m.answers, name, t('question.send')]);
    if (key === built) return;
    if (picks.length !== m.questions.length) picks = m.questions.map(() => ({ set: new Set(), other: '' }));
    built = key;
    const answered = m.status === 'answered';
    el.classList.toggle('is-answered', answered);
    el.setAttribute('aria-label', t('question.title', { agent: name }));
    const head = h('div', { class: 'question-card__head' }, m.agent ? agentIcon(m.agent, { size: 16 }) : icon('question'),
      h('span', { class: 'question-card__title', text: t(answered ? 'question.titleDone' : 'question.title', { agent: name }) }));
    if (answered) {
      const list = Array.isArray(m.answers) ? m.answers : null;
      el.replaceChildren(head, ...m.questions.map((q) => {
        const a = list && list.find((x) => x.question === q.question);
        const text = a ? a.choices.join(', ') : list ? t('question.skipped') : t('question.answeredBelow');
        return h('div', { class: 'question-card__done' }, h('span', { class: 'muted', text: q.question }), h('span', { class: a ? 'strong' : 'faint', text }));
      }));
      return;
    }
    submit = h('button', { class: 'btn btn--primary btn--sm', type: 'button', text: t('question.send'), on: { click: () => send(false) } });
    const blocks = m.questions.map(questionBlock);
    el.replaceChildren(head, ...blocks, h('div', { class: 'question-card__foot' }, submit,
      h('button', { class: 'btn btn--ghost btn--sm', type: 'button', text: t('question.skip'), on: { click: () => send(true) } }),
      h('span', { class: 'xs faint', text: t(m.live ? 'question.waiting' : 'question.later', { agent: name }) })));
    submit.disabled = !complete();
    el.querySelectorAll('.question-card__q').forEach((b, i) => b.querySelectorAll('.question-card__opt').forEach((row, n) => {
      const on = picks[i].set.has(m.questions[i].options[n].label);
      row.firstChild.checked = on; row.classList.toggle('is-on', on);
    }));
  }
  return { el, update };
}

/** Bar above the composer while a question waits: the card may be scrolled out of sight and the agent is paused until it is answered. */
export function mountQuestionBar(host, { store }) {
  let sig = '';
  host.className = 'approval-bar question-bar';
  host.setAttribute('role', 'status');
  function render() {
    const s = store.get();
    const p = activeProject(s);
    const q = p ? pendingQuestion(s.chats[p.id]) : null;
    const next = JSON.stringify([q && q.id, p && p.agent, t('question.go')]);
    if (next === sig) return;
    sig = next;
    host.hidden = !q;
    if (!q) { host.replaceChildren(); return; }
    host.replaceChildren(icon('question', 'approval-bar__ic'), h('span', { class: 'approval-bar__text', text: t('question.bar', { agent: t('agent.' + p.agent) }) }),
      h('button', { class: 'btn btn--sm btn--primary', type: 'button', text: t('question.go'), on: { click: () => {
        const card = document.querySelector('.question-card:not(.is-answered)');
        if (!card) return;
        card.scrollIntoView({ block: 'center' });
        const f = card.querySelector('input');
        (f || card).focus({ preventScroll: true });
      } } }));
  }
  store.subscribe(render);
  render();
}

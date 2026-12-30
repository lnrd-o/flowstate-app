import { AgentAdapter } from './base.js';
import { NORMALIZERS, classifyTool, normalizeQuestions } from '../../shared/events.js';
import { allowArgs, protectionArgs } from '../permissions.js';
import { modelArgs } from './model-spec.js';
import { routeOf } from './routes.js';

const MODES = new Set(['default', 'acceptEdits', 'plan']);
/** FlowState mode -> claude --permission-mode ('auto' = accept everything = bypassPermissions). */
export function claudeModeFor(mode) {
  if (mode === 'auto') return 'bypassPermissions';
  return MODES.has(mode) ? mode : 'default';
}

/**
 * Tools the CLI only offers when it can prompt (--permission-prompt-tool stdio). FlowState wants just AskUserQuestion from that set:
 * plans stay plain text ("Plan first"), and nothing may be handed to other projects.
 */
export const PROMPT_ONLY_TOOLS = Object.freeze(['EnterPlanMode', 'ExitPlanMode', 'SendToProject', 'SendToProjectContext']);

const controlLine = (requestId, response) => `${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })}\n`;

/** Refusal text for an action that needs the user's approval (same wording as the CLI, so the approval card recognises it). */
function refusal(tool, input) {
  const file = input?.file_path ?? input?.notebook_path;
  if (file) return `Claude requested permissions to ${tool === 'Read' ? 'read from' : 'write to'} ${file}, but you haven't granted it yet.`;
  return tool === 'Bash' || tool === 'PowerShell' ? `This ${tool} command requires approval` : `Claude requested permissions to use ${tool}, but you haven't granted it yet.`;
}

export class ClaudeAdapter extends AgentAdapter {
  constructor() {
    super('claude', NORMALIZERS.claude);
    this.closeStdinOnResult = true;
  }

  /** claude session ids are UUIDs. */
  validSession(id) { return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id); }

  buildArgs(project) {
    // Auto-accept keeps "always ask" protections (deny rules; acceptEdits + broad allows when the outside-project guard is on).
    const prot = project.mode === 'auto' ? protectionArgs(project) : null;
    const mode = prot ? prot.permissionMode : claudeModeFor(project.mode);
    return [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--input-format', 'stream-json',
      ...(project.sessionId ? ['--resume', project.sessionId] : []),
      ...modelArgs(routeOf(project) === 'deepseek' ? { ...project, effort: null } : project), // --effort is Anthropic-only
      '--permission-mode', mode,
      // Someone is at the chat: let Claude ask questions (AskUserQuestion) and wait for the answer. Unattended turns (scheduled tasks,
      // methodology runs) leave this out: without it the CLI has no question tool, so a turn can never hang waiting for nobody.
      ...(project.interactive ? ['--permission-prompt-tool', 'stdio', ...PROMPT_ONLY_TOOLS.flatMap((x) => ['--disallowedTools', x])] : []),
      ...(prot ? prot.args : []),
      ...allowArgs(project.allow), // per-turn narrow rules (see permissions.js); empty unless the user pressed "Allow this once"
    ];
  }

  /**
   * Prompts the CLI sends over stdout (verified on 2.1.354). Questions wait for the user ({ask}); every other request is refused at once,
   * exactly like the CLI does without a prompt tool, and reaches the user through the approval card at the end of the turn.
   * -> null (not a prompt) | { events, reply?, ask?: {id, requestId, input}, cancel?: requestId }
   */
  control(obj) {
    if (obj?.type === 'control_cancel_request') return { events: [], cancel: obj.request_id };
    if (obj?.type !== 'control_request') return null;
    const r = obj.request ?? {};
    if (r.subtype !== 'can_use_tool') return { events: [] };
    const tool = String(r.tool_name ?? 'tool');
    if (classifyTool('claude', tool) === 'ask') {
      const questions = normalizeQuestions(r.input);
      if (questions.length && r.tool_use_id) {
        return { events: [{ type: 'question', id: r.tool_use_id, questions, live: true }], ask: { id: r.tool_use_id, requestId: obj.request_id, input: r.input } };
      }
      return { events: [], reply: controlLine(obj.request_id, { behavior: 'deny', message: 'The question could not be shown. Ask it in plain text instead.' }) };
    }
    const message = refusal(tool, r.input);
    return {
      events: [{ type: 'permission-denied', id: r.tool_use_id, tool, reason: r.decision_reason_type, message }],
      reply: controlLine(obj.request_id, { behavior: 'deny', message }),
    };
  }

  /** answers: [{question, choices:[text]}]; empty = the user skipped the question. */
  answerPayload(ask, answers) {
    if (!answers.length) return controlLine(ask.requestId, { behavior: 'deny', message: 'The user skipped the question. Continue with your best judgement and say what you assumed.' });
    const map = {};
    const raw = Array.isArray(ask.input?.questions) ? ask.input.questions : [];
    for (const q of raw) {
      const clean = normalizeQuestions({ questions: [q] })[0]; // the CLI matches answers by its own (unclipped) question text
      const a = clean && answers.find((x) => x.question === clean.question);
      if (a) map[q.question] = a.choices.join(', ');
    }
    return controlLine(ask.requestId, { behavior: 'allow', updatedInput: { ...ask.input, answers: map } });
  }

  /** images: [{mime, dataBase64}] -> base64 image blocks BEFORE the text block. */
  stdinPayload(text, images = []) {
    const blocks = [];
    for (const i of images) {
      if (i?.dataBase64 && i.mime) blocks.push({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.dataBase64 } });
    }
    blocks.push({ type: 'text', text });
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: blocks } })}\n`;
  }
}

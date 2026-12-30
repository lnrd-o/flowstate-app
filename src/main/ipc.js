import path from 'node:path';
import { CH } from '../shared/ipc.js';
import { createOpencodeInstaller } from './opencode-install.js';
import { ID_RE, KEY_RE, LIMITS } from '../shared/methodology.js';

const isStr = (v) => typeof v === 'string' && v.length > 0;
const isRel = (v) => typeof v === 'string' && v.length <= 1024;
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64;

/**
 * Registers every CH invoke channel. All collaborators are injected so this is testable without Electron.
 * getWindow() -> object with webContents.send / isDestroyed (or null).
 */
export function registerIpc({ ipcMain, getWindow, dialog, settings, projects, agents, health, git, onSettings,
  prompts, files, dashboards, prereq, auth, remote, history, methodologies, recorder, runner, login, windowCtl, services = {} }) {
  const need = (id) => {
    if (!isStr(id)) throw new TypeError('projectId required');
    const p = projects.get(id);
    if (!p) throw new Error('Unknown project');
    return p;
  };
  const push = (channel, payload) => {
    const w = getWindow();
    if (w && !w.isDestroyed?.() && !w.webContents?.isDestroyed?.()) w.webContents.send(channel, payload);
  };
  const isMid = (v) => typeof v === 'string' && ID_RE.test(v);
  const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isAgent = (a) => a === 'claude' || a === 'agy' || a === 'opencode';
  const needAgent = (a) => { if (!isAgent(a)) throw new TypeError('invalid agent'); return a; };
  const optInt = (v, lo, hi, name) => {
    if (v === undefined) return undefined;
    if (!Number.isInteger(v) || v < lo || v > hi) throw new TypeError(`invalid ${name}`);
    return v;
  };
  // Phase 7 services are pluggable (src/main/services.js loads src/main/svc/<name>.js). A missing service rejects with a clear error
  // instead of crashing, so the app keeps working while a service is being built.
  const svc = (name) => {
    const s = services[name];
    if (!s) throw new Error(`service not available: ${name}`);
    return s;
  };
  const isJsonPatch = (v, max = 16384) => {
    if (!isPlain(v)) return false;
    try { return JSON.stringify(v).length <= max; } catch { return false; }
  };
  const ATTACH_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const phase7 = () => ({
    [CH.modelsList]: (_e, agent) => svc('models').list(needAgent(agent)),
    [CH.usageGet]: () => svc('usage').get(),
    [CH.deepseekSetKey]: (_e, key) => {
      if (key !== null && (typeof key !== 'string' || key.length < 8 || key.length > 300 || /\s/.test(key))) throw new TypeError('invalid key');
      return svc('deepseek').setKey(key);
    },
    [CH.deepseekStatus]: (_e, force) => svc('deepseek').status(force === true),
    [CH.menuModel]: () => svc('menu').model(),
    [CH.menuInvoke]: (_e, id) => {
      if (typeof id !== 'string' || !/^[a-z][A-Za-z0-9.]{0,63}(?::[A-Za-z0-9-]{1,64})?$/.test(id)) throw new TypeError('invalid menu id');
      return svc('menu').invoke(id);
    },
    [CH.tasksList]: () => svc('tasks').list(),
    [CH.tasksStop]: (_e, req) => {
      if (!isPlain(req) || !['agent', 'dashboard', 'remote', 'methodology', 'login', 'watcher'].includes(req.kind) || !isId(req.id)) throw new TypeError('invalid task');
      return svc('tasks').stop({ kind: req.kind, id: req.id });
    },
    [CH.storeStatus]: (_e, id) => { need(id); return svc('store').status(id); },
    [CH.storeSave]: (_e, id) => { need(id); return svc('store').save(id); },
    [CH.storeOpenFolder]: () => svc('store').openFolder(),
    [CH.storeClear]: (_e, id, what) => {
      need(id);
      if (what !== 'history' && what !== 'all') throw new TypeError('invalid scope');
      return svc('store').clear(id, what);
    },
    [CH.uiGet]: () => svc('ui').get(),
    [CH.uiSet]: (_e, patch) => { if (!isJsonPatch(patch)) throw new TypeError('invalid patch'); return svc('ui').set(patch); },
    [CH.uiProjectGet]: (_e, id) => { need(id); return svc('ui').projectGet(id); },
    [CH.uiProjectSet]: (_e, id, patch) => { need(id); if (!isJsonPatch(patch)) throw new TypeError('invalid patch'); return svc('ui').projectSet(id, patch); },
    [CH.attachmentsSave]: (_e, id, meta) => {
      need(id);
      if (!isPlain(meta)) throw new TypeError('attachment required');
      if (typeof meta.name !== 'string' || meta.name.length > 120) throw new TypeError('invalid name');
      if (!ATTACH_MIMES.includes(meta.mime)) throw new TypeError('unsupported image type');
      if (typeof meta.dataBase64 !== 'string' || meta.dataBase64.length > 12 * 1024 * 1024) throw new TypeError('image too large (max 8 MB)');
      return svc('attachments').save(id, { name: meta.name, mime: meta.mime, dataBase64: meta.dataBase64 });
    },
    [CH.attachmentsRead]: (_e, id, rel) => { need(id); if (!isRel(rel) || !rel.startsWith('.flowstate/attachments/')) throw new TypeError('invalid attachment path'); return svc('attachments').read(id, rel); },
    [CH.filesPick]: (_e, opts = {}) => {
      if (!isPlain(opts)) throw new TypeError('options must be an object');
      if (opts.kind !== undefined && !['office', 'data', 'any'].includes(opts.kind)) throw new TypeError('invalid kind');
      return svc('imports').pick({ kind: opts.kind ?? 'office', multi: opts.multi === true });
    },
    [CH.filesImport]: (_e, id, sourcePath) => {
      need(id);
      if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) || sourcePath.length > 1024) throw new TypeError('source path must be an absolute path');
      return svc('imports').importFile(id, sourcePath);
    },
    [CH.projectsDefaultDir]: () => svc('imports').defaultDir(),
    [CH.projectsNewDir]: (_e, title) => {
      if (typeof title !== 'string' || !title.trim() || title.length > 200) throw new TypeError('project name required (max 200 characters)');
      return svc('imports').newProjectDir(title);
    },
    [CH.appInfo]: () => ({ ...svc('boot').info(), status: services?.tray?.status?.() ?? null }), // status = the icon next to the clock (svc/status-icons.js)
    [CH.appReady]: () => svc('boot').ready(),
    [CH.appFlushed]: () => svc('boot').flushed(),
  });
  const phase4 = () => ({
    [CH.loginStart]: (_e, agent, opts = {}) => {
      needAgent(agent);
      if (!isPlain(opts)) throw new TypeError('options must be an object');
      const { kind, email } = opts;
      if (kind !== undefined && !['claudeai', 'console', 'sso'].includes(kind)) throw new TypeError('invalid kind');
      if (email !== undefined && (typeof email !== 'string' || email.length > 254)) throw new TypeError('invalid email');
      const clean = { kind, email: email || undefined, cols: optInt(opts.cols, 20, 300, 'cols'), rows: optInt(opts.rows, 5, 100, 'rows') };
      return login.start(agent, clean);
    },
    [CH.loginInput]: (_e, agent, data) => {
      needAgent(agent);
      if (typeof data !== 'string') throw new TypeError('data must be a string');
      if (data.length > 8192) throw new TypeError('data too long');
      login.input(agent, data);
    },
    [CH.loginResize]: (_e, agent, cols, rows) => {
      needAgent(agent);
      if (!Number.isInteger(cols) || !Number.isInteger(rows)) throw new TypeError('cols and rows must be integers');
      login.resize(agent, cols, rows);
    },
    [CH.loginCancel]: (_e, agent) => { needAgent(agent); login.cancel(agent); },
    [CH.loginStatus]: () => login.status(),
    [CH.loginLogout]: (_e, agent) => login.logout(needAgent(agent)),
    [CH.windowInfo]: () => windowCtl.windowInfo(),
    [CH.windowSetTheme]: (_e, theme) => {
      if (!isPlain(theme)) throw new TypeError('theme required');
      windowCtl.setTheme({ color: theme.color, symbolColor: theme.symbolColor, height: theme.height });
    },
    [CH.windowAction]: (_e, name) => {
      if (!['minimize', 'toggle-maximize', 'close'].includes(name)) throw new TypeError('invalid action');
      windowCtl.action(name);
    },
  });
  const phase3 = () => ({
    // optional projectId: also list / read <project>/.flowstate/methodologies/*.json (source 'project')
    [CH.methodList]: (_e, projectId) => { if (projectId !== undefined) need(projectId); return methodologies.list(projectId); },
    [CH.methodGet]: (_e, id, projectId) => { if (!isMid(id)) throw new TypeError('invalid methodology id'); if (projectId !== undefined) need(projectId); return methodologies.get(id, projectId); },
    [CH.methodSave]: (_e, m) => { if (!isPlain(m)) throw new TypeError('methodology required'); return methodologies.save(m); },
    [CH.methodDelete]: (_e, id) => { if (!isMid(id)) throw new TypeError('invalid methodology id'); methodologies.delete(id); },
    [CH.methodRecord]: (_e, projectId, opts = {}) => {
      need(projectId);
      if (!isPlain(opts)) throw new TypeError('options must be an object');
      const { name, fromTs, toTs } = opts;
      if (name !== undefined && (typeof name !== 'string' || name.length > 200)) throw new TypeError('invalid name');
      for (const t of [fromTs, toTs]) if (t !== undefined && !Number.isFinite(t)) throw new TypeError('invalid timestamp');
      return recorder.record(projectId, { name, fromTs, toTs });
    },
    [CH.methodImport]: () => methodologies.import(),
    [CH.methodExport]: (_e, id) => { if (!isMid(id)) throw new TypeError('invalid methodology id'); return methodologies.export(id); },
    [CH.methodRun]: (_e, projectId, methodologyId, vars = {}) => {
      need(projectId);
      if (!isMid(methodologyId)) throw new TypeError('invalid methodology id');
      if (!isPlain(vars)) throw new TypeError('vars must be a plain object');
      const keys = Object.keys(vars);
      if (keys.length > LIMITS.vars) throw new TypeError('too many vars');
      if (keys.some((k) => !KEY_RE.test(k))) throw new TypeError('invalid var name');
      return runner.run(projectId, methodologyId, vars);
    },
    [CH.methodRespond]: (_e, runId, nodeId, response) => {
      if (!isId(runId)) throw new TypeError('run id required');
      if (typeof nodeId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(nodeId)) throw new TypeError('invalid node id');
      if (!isPlain(response)) throw new TypeError('response required');
      return runner.respond(runId, nodeId, response);
    },
    [CH.methodStop]: (_e, runId) => { if (!isId(runId)) throw new TypeError('run id required'); runner.stop(runId); },
    [CH.methodRunState]: (_e, id) => { need(id); return runner.state(id); },
  });
  const phase2 = () => ({
    [CH.promptsList]: () => prompts.list(),
    [CH.promptsSave]: (_e, t) => prompts.save(t),
    [CH.promptsDelete]: (_e, id) => { if (!isId(id)) throw new TypeError('template id required'); prompts.delete(id); },
    [CH.promptsExport]: (_e, projectId, id) => { const p = need(projectId); if (!isId(id)) throw new TypeError('template id required'); return prompts.export(p, id); },
    [CH.filesList]: (_e, id, rel = '') => { need(id); if (!isRel(rel)) throw new TypeError('invalid path'); return files.list(id, rel); },
    [CH.filesRead]: (_e, id, rel) => { need(id); if (!isStr(rel) || !isRel(rel)) throw new TypeError('path required'); return files.read(id, rel); },
    [CH.filesPreview]: (_e, id, rel) => { need(id); if (!isStr(rel) || !isRel(rel)) throw new TypeError('path required'); return svc('preview').preview(id, rel); },
    [CH.filesReveal]: (_e, id, rel) => { need(id); if (!isStr(rel) || !isRel(rel)) throw new TypeError('path required'); return files.reveal(id, rel); },
    [CH.filesOpen]: (_e, id, rel) => { need(id); if (!isStr(rel) || !isRel(rel)) throw new TypeError('path required'); return files.open(id, rel); },
    [CH.filesWatch]: (_e, id) => { need(id); files.watch(id); },
    [CH.dashboardStatus]: (_e, id) => { need(id); return dashboards.status(id); },
    [CH.dashboardSetup]: (_e, id, opts = {}) => {
      need(id);
      if (!isPlain(opts) || (opts.choice !== undefined && opts.choice !== 'global' && opts.choice !== 'venv')) throw new TypeError('invalid choice');
      return dashboards.setup(id, { choice: opts.choice });
    },
    [CH.dashboardStart]: (_e, id, app) => { need(id); if (!isStr(app) || !isRel(app)) throw new TypeError('app path required'); return dashboards.start(id, app); },
    [CH.dashboardStop]: (_e, id) => { need(id); dashboards.stop(id); },
    [CH.prereqInstallOpencode]: () => { opencodeInstaller ??= createOpencodeInstaller(); return opencodeInstaller.install(); },
    [CH.prereqInstall]: (_e, id) => { if (!isStr(id) || id.length > 16) throw new TypeError('prerequisite id required'); return prereq.install(id); },
    [CH.authLogin]: (_e, agent) => { if (!isAgent(agent)) throw new TypeError('invalid agent'); return auth.login(agent); },
    [CH.remoteStatus]: (_e, id) => { need(id); return remote.status(id); },
    [CH.remoteStart]: (_e, id) => { need(id); return remote.start(id); },
    [CH.remoteStop]: (_e, id) => { need(id); return remote.stop(id); },
    [CH.historyGet]: (_e, id) => { need(id); return history.get(id); },
    [CH.historyClear]: (_e, id) => { need(id); history.clear(id); },
  });
  let opencodeInstaller = null; // created on first use (user clicked "Install OpenCode")
  const handlers = {
    [CH.settingsGet]: () => settings.get(),
    [CH.settingsSet]: (_e, patch) => {
      const s = settings.set(patch);
      onSettings?.(s);
      return s;
    },
    [CH.projectsList]: () => projects.list(),
    [CH.projectsAdd]: async (_e, opts) => {
      if (!opts || typeof opts !== 'object') throw new TypeError('options required');
      if (!isStr(opts.path) || !path.isAbsolute(opts.path)) throw new TypeError('path must be an absolute string');
      const p = projects.add(opts);
      if (p.autoCommit) await git.init(p.path);
      return p;
    },
    [CH.projectsUpdate]: async (_e, id, patch) => {
      need(id);
      if (!patch || typeof patch !== 'object') throw new TypeError('patch required');
      const p = projects.update(id, patch);
      if (patch.autoCommit === true) await git.init(p.path);
      return p;
    },
    [CH.projectsRemove]: (_e, id) => {
      const p = need(id);
      agents.stop(p.id);
      runner?.forgetProject(p.id);
      files?.closeWatcher(p.id);
      dashboards?.stop(p.id);
      remote?.stopForRemoved(p).catch(() => {});
      history?.forget(p.id); // registry only: the folder history stays so re-adding the folder reloads it
      projects.remove(id);
    },
    [CH.projectsPickFolder]: async () => {
      const r = await dialog.showOpenDialog(getWindow() ?? undefined, { properties: ['openDirectory', 'createDirectory'] });
      return r.canceled || !r.filePaths?.length ? null : r.filePaths[0];
    },
    [CH.agentSend]: (_e, req) => {
      if (!req || typeof req !== 'object') throw new TypeError('request required');
      need(req.projectId);
      if (!isStr(req.text)) throw new TypeError('text required');
      // `allow` = optional per-turn narrow rules [{tool, pattern}]; strictly validated by the agent manager (permissions.js)
      // `images` = optional [{rel}] from attachments:save (max 5), resolved to files inside <project>/.flowstate/attachments by the manager
      if (req.images !== undefined) {
        if (!Array.isArray(req.images) || req.images.length > 5 || req.images.some((i) => !isPlain(i) || !isRel(i.rel) || !i.rel.startsWith('.flowstate/attachments/'))) throw new TypeError('invalid images');
      }
      return agents.send({
        projectId: req.projectId, text: req.text, interactive: true,
        ...(req.allow !== undefined ? { allow: req.allow } : {}),
        ...(req.unprotect !== undefined ? { unprotect: req.unprotect } : {}),
        ...(req.images !== undefined ? { images: req.images.map((i) => ({ rel: i.rel })) } : {}),
        // `mode` = optional per-turn override; only 'plan' is accepted from the renderer ("Plan first": propose, don't change files)
        ...(req.mode === 'plan' ? { mode: 'plan' } : {}),
      });
    },
    [CH.agentAnswer]: (_e, req) => {
      if (!isPlain(req)) throw new TypeError('request required');
      need(req.projectId);
      if (!isStr(req.questionId) || req.questionId.length > 200) throw new TypeError('questionId required');
      const okText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
      if (!Array.isArray(req.answers) || req.answers.length > 6
        || req.answers.some((a) => !isPlain(a) || !okText(a.question, 600) || !Array.isArray(a.choices) || !a.choices.length || a.choices.length > 13 || a.choices.some((c) => !okText(c, 4000)))) throw new TypeError('invalid answers');
      return { ok: agents.answer(req.projectId, req.questionId, req.answers.map((a) => ({ question: a.question, choices: [...a.choices] }))) };
    },
    [CH.agentStop]: (_e, id) => { need(id); agents.stop(id); },
    [CH.agentStatus]: (_e, id) => { need(id); return agents.status(id); },
    [CH.healthCheck]: () => health.poll(),
    [CH.gitStatus]: (_e, id) => git.status(need(id).path),
    [CH.gitUndoTurn]: (_e, id) => git.undoTurn(need(id).path),
    [CH.threadsList]: (_e, id) => { need(id); return svc('threads').list(id); },
    [CH.threadsCreate]: (_e, id, o) => { need(id); return svc('threads').create(id, isPlain(o) ? o : {}); },
    [CH.threadsSwitch]: (_e, id, tid) => { need(id); if (!isStr(tid)) throw new TypeError('invalid thread'); return svc('threads').switch(id, tid); },
    [CH.threadsRename]: (_e, id, tid, title) => { need(id); if (!isStr(tid) || !isStr(title)) throw new TypeError('invalid request'); return svc('threads').rename(id, tid, title); },
    [CH.threadsRemove]: (_e, id, tid) => { need(id); if (!isStr(tid)) throw new TypeError('invalid thread'); return svc('threads').remove(id, tid); },
    [CH.termStart]: (_e, id, o) => { need(id); return svc('term').start(id, isPlain(o) ? o : {}); },
    [CH.termInput]: (_e, id, data) => { need(id); return isStr(data) ? svc('term').input(id, data) : false; },
    [CH.termResize]: (_e, id, cols, rows) => { need(id); return svc('term').resize(id, cols, rows); },
    [CH.termStop]: (_e, id) => { need(id); return svc('term').stop(id); },
    [CH.embInfo]: (_e, id) => { need(id); return svc('embedded').info(id); },
    [CH.embPorts]: (_e, id) => { need(id); return svc('embedded').ports(id); },
    [CH.embBoards]: (_e, id) => { need(id); return svc('embedded').boards(id); },
    [CH.embStart]: (_e, id, o) => { need(id); return svc('embedded').start(id, isPlain(o) ? o : {}); },
    [CH.embStop]: (_e, id) => { need(id); return svc('embedded').stop(id); },
    [CH.embMonitorStart]: (_e, id, o) => { need(id); return svc('embedded').monitorStart(id, isPlain(o) ? o : {}); },
    [CH.embMonitorInput]: (_e, id, text) => { need(id); return svc('embedded').monitorInput(id, text); },
    [CH.embMonitorStop]: (_e, id) => { need(id); return svc('embedded').monitorStop(id); },
    [CH.workflowCompareSheet]: (_e, id, rel) => { need(id); if (!isRel(rel)) throw new TypeError('invalid path'); return svc('workflow').compareSheet(id, rel); },
    [CH.workflowExportPdf]: (_e, id, o) => { need(id); if (!isPlain(o) || !isStr(o.html)) throw new TypeError('invalid request'); return svc('workflow').exportPdf(id, { html: o.html, title: isStr(o.title) ? o.title.slice(0, 80) : 'report' }); },
    [CH.scheduleList]: () => svc('schedule').list(),
    [CH.scheduleSave]: (_e, task) => { if (!isPlain(task)) throw new TypeError('task required'); return svc('schedule').save(task); },
    [CH.scheduleRemove]: (_e, id) => { if (!isStr(id)) throw new TypeError('id required'); return svc('schedule').remove(id); },
    [CH.scheduleRunNow]: (_e, id) => { if (!isStr(id)) throw new TypeError('id required'); return svc('schedule').runNow(id); },
    [CH.updateStatus]: () => svc('updater').status(),
    [CH.updateCheck]: () => svc('updater').check(),
    [CH.updateInstall]: () => svc('updater').install(),
    [CH.updateCancel]: () => svc('updater').cancel(),
    [CH.versionsList]: (_e, id, o) => { need(id); return svc('versions').list(id, isPlain(o) ? o : {}); },
    [CH.versionsSave]: (_e, id, o) => { need(id); if (!isPlain(o)) throw new TypeError('invalid request'); return svc('versions').save(id, o); },
    [CH.versionsCompare]: (_e, id, o) => { need(id); if (!isPlain(o)) throw new TypeError('invalid request'); return svc('versions').compare(id, o); },
    [CH.versionsRestore]: (_e, id, o) => { need(id); if (!isPlain(o)) throw new TypeError('invalid request'); return svc('versions').restore(id, o); },
    [CH.versionsBranch]: (_e, id, o) => { need(id); if (!isPlain(o)) throw new TypeError('invalid request'); return svc('versions').branch(id, o); },
    ...phase2(),
    ...phase3(),
    ...phase4(),
    ...phase7(),
  };
  for (const [ch, fn] of Object.entries(handlers)) ipcMain.handle(ch, fn);

  return {
    handlers,
    pushAgentEvent: (projectId, event) => push(CH.evAgent, { projectId, event }),
    pushHealth: (h) => push(CH.evHealth, h),
    push,
  };
}

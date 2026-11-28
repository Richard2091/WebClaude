// 服务端实现的 claude.web.LocalSessions（Code 标签页本地会话），后端是 claude CLI
// 方法签名、事件信封、会话记录字段都按 docs/protocol.md
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { CliSession } = require('./cli-session');
const { assertAllowed, isAllowed, ROOTS } = require('./fs-browse');
const { DATA_DIR, writePrivate } = require('./data-dir');

const NS = 'claude.web.LocalSessions.';
const EVENT_PATH = NS + 'onOnEvent';
const STORE = path.join(DATA_DIR, 'sessions.json');
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const TRANSCRIPT_TYPES = new Set(['user', 'assistant', 'system']);
const MEMORY_LIMIT = 2000; // 每个会话在内存里最多保留的消息数（落盘的 jsonl 才是完整记录）

// ---------- 输入校验：这些值会成为 CLI 的命令行参数或文件名 ----------
const SESSION_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^[A-Za-z0-9._\-\[\]]{1,100}$/;
const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto']);
function checkSessionId(id) { if (typeof id !== 'string' || !SESSION_ID.test(id)) throw new Error('会话 id 格式不正确'); return id; }
function checkModel(m) { if (m == null || m === '') return null; if (typeof m !== 'string' || !MODEL.test(m)) throw new Error('模型名称不合法'); return m; }
function checkMode(m) {
  if (m == null || m === '') return 'default';
  if (!PERMISSION_MODES.has(m)) throw new Error('权限模式不合法');
  // 设了 WEBCLAUDE_ROOTS 时禁止"跳过所有权限确认"，否则 Claude 无需确认就能操作目录之外的文件
  if (m === 'bypassPermissions' && ROOTS.length) throw new Error('服务端设置了 WEBCLAUDE_ROOTS，不允许跳过权限确认');
  return m;
}
function realDir(p) { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } }

const allRuntimes = new Set(); // 用于服务退出时结束所有 CLI 进程
function stopAll() { for (const r of allRuntimes) { try { r.cli.stop(true); } catch {} } }

function createHandlers({ broadcast, log }) {
  const records = new Map(); // sessionId -> 会话记录（发给前端的结构）
  const runtime = new Map(); // sessionId -> { cli, memory: [], pending: Map(requestId -> {cliId, request}) }

  // ---------- 持久化（data/ 只允许当前用户访问，载入时仍逐条校验） ----------
  try {
    for (const r of JSON.parse(fs.readFileSync(STORE, 'utf8'))) {
      try {
        checkSessionId(r.sessionId); r.model = checkModel(r.model); r.permissionMode = PERMISSION_MODES.has(r.permissionMode) ? r.permissionMode : 'default';
        if (typeof r.cwd !== 'string') continue;
      } catch { continue; }
      records.set(r.sessionId, { ...r, isRunning: false, turnRunning: false, pendingToolPermissions: [], folderExists: fs.existsSync(r.cwd) });
    }
    log(`[会话] 已载入 ${records.size} 个历史会话`);
  } catch {}
  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { writePrivate('sessions.json', JSON.stringify([...records.values()].map(({ pendingToolPermissions, ...r }) => r), null, 1)); }
      catch (e) { log('[会话] 保存失败', e.message); }
    }, 300);
  }

  const emit = (ev) => broadcast(EVENT_PATH, ev);
  const cliIdOf = (sessionId) => sessionId.replace(/^local_/, '');
  function updated(id, extra) {
    const s = records.get(id);
    if (!s) return;
    save();
    emit({ type: 'session_updated', sessionId: id, session: s, ...extra });
  }

  function rt(id) {
    let r = runtime.get(id);
    if (r) return r;
    const s = records.get(id);
    if (!s) throw new Error(`会话不存在：${id}`);
    const cli = new CliSession({ cliSessionId: cliIdOf(id), cwd: s.cwd, model: s.model, permissionMode: s.permissionMode, started: !!s.cliStarted });
    r = { cli, memory: [], pending: new Map() };
    runtime.set(id, r);
    allRuntimes.add(r);

    cli.on('log', (l) => log(`[CLI ${id.slice(6, 14)}]`, l));
    cli.on('started', () => { if (!s.cliStarted) { s.cliStarted = true; save(); } });
    cli.on('sdk', (m) => {
      if (m.type !== 'stream_event') {
        m.timestamp = m.timestamp || new Date().toISOString();
        if (TRANSCRIPT_TYPES.has(m.type) && m.uuid) remember(r, m);
      }
      emit({ type: 'message', sessionId: id, message: m });
      if (m.type === 'system' && m.subtype === 'post_turn_summary') {
        const { title, description, status_category, status_detail, recent_action, needs_action } = m;
        s.postTurnSummary = { title, description, status_category, status_detail, recent_action, needs_action };
      }
      if (m.type === 'result' && !m.parent_tool_use_id) {
        s.isRunning = false; s.turnRunning = false; s.lastActivityAt = Date.now();
        updated(id);
      }
    });
    cli.on('permission', (cliId, req) => {
      const request = {
        requestId: crypto.randomUUID(), sessionId: id, toolName: req.tool_name, input: req.input,
        suggestions: req.permission_suggestions, decisionReason: req.decision_reason || '', blockedPath: req.blocked_path,
        description: req.description, cliToolUseId: req.tool_use_id, modeAtAsk: s.permissionMode,
      };
      r.pending.set(request.requestId, { cliId, request });
      s.pendingToolPermissions = [...r.pending.values()].map((p) => p.request);
      emit({ type: 'tool_permission_request', sessionId: id, request });
      updated(id);
    });
    cli.on('permissionCancelled', (cliId) => {
      for (const [rid, p] of r.pending) if (p.cliId === cliId) resolvePermission(id, rid);
    });
    cli.on('fatal', (msg) => {
      s.isRunning = false; s.turnRunning = false;
      emit({ type: 'error', sessionId: id, error: msg, errorCategory: 'cli_start_failed' });
      updated(id);
    });
    cli.on('exit', ({ code, stderr }) => {
      const wasRunning = s.isRunning;
      s.isRunning = false; s.turnRunning = false;
      if (code && wasRunning) emit({ type: 'error', sessionId: id, error: `claude CLI 异常退出（code=${code}）${stderr ? '：' + stderr.trim().split('\n').pop() : ''}`, errorCategory: 'cli_crashed' });
      emit({ type: 'close', sessionId: id, code: code ? 1 : 0, session: s });
      save();
    });
    return r;
  }

  function remember(r, m) {
    const i = r.memory.findIndex((x) => x.uuid === m.uuid);
    if (i >= 0) r.memory[i] = m; else r.memory.push(m);
    if (r.memory.length > MEMORY_LIMIT) r.memory.splice(0, r.memory.length - MEMORY_LIMIT);
  }

  function resolvePermission(id, requestId) {
    const r = runtime.get(id);
    const s = records.get(id);
    const p = r && r.pending.get(requestId);
    if (!p) return;
    r.pending.delete(requestId);
    s.pendingToolPermissions = [...r.pending.values()].map((x) => x.request);
    const { requestId: rid, sessionId, toolName, input } = p.request;
    emit({ type: 'tool_permission_resolved', sessionId: id, request: { requestId: rid, sessionId, toolName, input } });
    updated(id);
  }

  // 用户回显：写 CLI 之前先发，uuid 与前端乐观回显一致（docs/protocol.md 1.4）
  function echoUser(id, content, msgUuid, priority) {
    const m = { type: 'user', uuid: msgUuid, session_id: cliIdOf(id), parent_tool_use_id: null, client_platform: 'desktop_app',
      timestamp: new Date().toISOString(), message: { role: 'user', content } };
    if (priority) m.priority = priority;
    remember(rt(id), m);
    emit({ type: 'message', sessionId: id, message: m });
  }

  function buildContent(text, images) {
    if (!Array.isArray(images) || !images.length) return text;
    const blocks = [];
    for (const img of images) {
      const data = img && (img.data || img.base64);
      if (data) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType || img.media_type || 'image/png', data } });
    }
    blocks.push({ type: 'text', text });
    return blocks;
  }

  function sendToCli(id, text, images, msgUuid, priority) {
    const s = records.get(id);
    if (!s) throw new Error(`会话不存在：${id}`);
    assertAllowed(s.cwd);
    if (typeof text !== 'string') throw new Error('消息必须是文本');
    if (priority !== undefined && !['later', 'next', 'now'].includes(priority)) priority = undefined;
    if (msgUuid !== undefined && msgUuid !== null && (typeof msgUuid !== 'string' || msgUuid.length > 64)) throw new Error('消息 id 不合法');
    const r = rt(id);
    msgUuid = msgUuid || crypto.randomUUID();
    const content = buildContent(text, images);
    const busy = r.cli.turnRunning;
    echoUser(id, content, msgUuid, busy ? (priority || 'later') : undefined);
    if (!s.isRunning) { s.isRunning = true; s.turnRunning = true; }
    s.lastActivityAt = Date.now();
    s.lastUserMessage = String(text).slice(0, 400);
    updated(id);
    try {
      r.cli.send(content, msgUuid, busy ? (priority || 'later') : undefined);
    } catch (e) {
      s.isRunning = false; s.turnRunning = false;
      emit({ type: 'error', sessionId: id, error: e.message, errorCategory: 'cli_start_failed' });
      updated(id);
    }
  }

  // ---------- 对话记录：优先读 CLI 落盘的 jsonl，读不到用内存 ----------
  function findJsonl(cliId) {
    const dir = path.join(CONFIG_DIR, 'projects');
    try {
      for (const d of fs.readdirSync(dir)) {
        const f = path.join(dir, d, cliId + '.jsonl');
        if (fs.existsSync(f)) return f;
      }
    } catch {}
    return null;
  }
  function transcriptRows(id) {
    const f = findJsonl(cliIdOf(id));
    const mem = runtime.get(id) ? runtime.get(id).memory : [];
    if (!f) return mem;
    const rows = [];
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (TRANSCRIPT_TYPES.has(m.type) && m.uuid) rows.push(m); } catch {}
    }
    // 内存里有、但还没落盘的行（例如刚发出的回显）补在后面
    const seen = new Set(rows.map((x) => x.uuid));
    for (const m of mem) if (!seen.has(m.uuid)) rows.push(m);
    return rows;
  }

  // ---------- 方法 ----------
  const H = {};
  H.getSession = (id) => records.get(id) || null;
  H.getAll = () => [...records.values()];
  H.getSessionList = () => ({ sessions: [...records.values()].filter((s) => !s.isArchived), loadGeneration: 1, archivedPending: false, restPending: false });
  H.loadArchivedSessions = () => [...records.values()].filter((s) => s.isArchived);

  // 最近用过的工作目录（前端"选择文件夹"下拉里的最近项目）
  H.getDetectedProjects = () => {
    const by = new Map();
    for (const s of records.values()) {
      if (!fs.existsSync(s.cwd) || !isAllowed(s.cwd)) continue;
      const t = s.lastActivityAt || s.createdAt || 0;
      if (!by.has(s.cwd) || by.get(s.cwd).lastActivity < t) by.set(s.cwd, { path: s.cwd, name: path.basename(s.cwd) || s.cwd, lastActivity: t });
    }
    return [...by.values()].sort((a, b) => b.lastActivity - a.lastActivity).slice(0, 20);
  };

  H.start = (info) => {
    if (!info || typeof info.cwd !== 'string') throw new Error('缺少工作目录');
    const id = checkSessionId(info.sessionId || 'local_' + crypto.randomUUID());
    if (records.has(id)) throw new Error('会话已存在');
    const model = checkModel(info.model);
    const permissionMode = checkMode(info.permissionMode);
    // 记录并交给 CLI 的是解析符号链接之后的真实路径，避免"校验后再把目录换成指向别处的链接"
    const cwd = realDir(info.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`工作目录不存在：${info.cwd}`);
    assertAllowed(cwd);
    const now = Date.now();
    const s = {
      sessionId: id, cwd, originCwd: cwd, isRunning: true, turnRunning: true,
      title: String(info.typedText || info.message || '新会话').replace(/\s+/g, ' ').slice(0, 60), titleSource: 'auto',
      createdAt: now, lastActivityAt: now, isArchived: false, model,
      permissionMode, pendingToolPermissions: [], homePath: os.homedir(),
      folderExists: true, cliStarted: false,
    };
    records.set(id, s);
    emit({ type: 'start', sessionId: id, session: s });
    s.isRunning = false; // 让 sendToCli 走“开始运行”分支并发 session_updated
    sendToCli(id, info.message, info.images, info.messageUuid);
    return { sessionId: id };
  };

  H.sendMessage = (id, message, images, _toolStates, _attachments, priority, _gates, messageUuid) => {
    sendToCli(id, message, images, messageUuid, priority || undefined);
  };

  H.interrupt = async (id) => {
    const r = runtime.get(id);
    if (!r || !r.cli.alive) { const s = records.get(id); if (s) { s.isRunning = false; s.turnRunning = false; emit({ type: 'close', sessionId: id, code: 0, session: s }); } return; }
    const res = await r.cli.interrupt();
    if (res === null) r.cli.stop(); // 不回应就升级为 stop
  };

  H.stop = (id) => {
    const r = runtime.get(id);
    const s = records.get(id);
    if (r) r.cli.stop();
    if (s) { s.isRunning = false; s.turnRunning = false; emit({ type: 'stopped', sessionId: id, session: s }); save(); }
  };

  H.respondToToolPermission = (requestId, decision, updatedInput) => {
    for (const [id, r] of runtime) {
      const p = r.pending.get(requestId);
      if (!p) continue;
      // ExitPlanMode 可带 _targetMode 切换权限模式，同样要过白名单（例如 WEBCLAUDE_ROOTS 下不许切到 bypassPermissions）
      if (updatedInput && typeof updatedInput === 'object' && '_targetMode' in updatedInput) {
        updatedInput = { ...updatedInput };
        try { updatedInput._targetMode = checkMode(updatedInput._targetMode); } catch { updatedInput._targetMode = 'default'; }
      }
      r.cli.respondPermission(p.cliId, decision, updatedInput);
      resolvePermission(id, requestId);
      return;
    }
    log('[权限] 找不到请求', requestId);
  };

  H.setModel = async (id, model) => {
    const s = records.get(id);
    if (!s) return;
    s.model = checkModel(model);
    const r = runtime.get(id);
    if (r) await r.cli.setModel(model);
    updated(id);
  };

  H.setPermissionMode = async (id, mode) => {
    const s = records.get(id);
    if (!s) return false;
    mode = checkMode(mode);
    s.permissionMode = mode;
    const r = runtime.get(id);
    if (r) await r.cli.setPermissionMode(mode);
    emit({ type: 'permission_mode_changed', sessionId: id, permissionMode: mode });
    updated(id);
    return true;
  };

  H.getTranscript = (id) => (records.has(id) ? transcriptRows(id) : []);
  H.getTranscriptTail = (id, limit = 50) => {
    const rows = records.has(id) ? transcriptRows(id) : [];
    return { messages: rows.slice(-limit), hasMore: rows.length > limit };
  };
  H.getTranscriptPage = (id, beforeUuid, limit = 200) => {
    if (!records.has(id)) return { messages: [], hasMore: false, found: false, totalRows: 0 };
    limit = Math.max(1, Math.min(1000, Number(limit) || 200));
    const rows = transcriptRows(id);
    let end = rows.length;
    if (beforeUuid) {
      end = rows.findIndex((x) => x.uuid === beforeUuid);
      if (end < 0) return { messages: [], hasMore: false, found: false, totalRows: rows.length };
    }
    const start = Math.max(0, end - limit);
    return { messages: rows.slice(start, end), hasMore: start > 0, found: true, totalRows: rows.length, source: 'full' };
  };
  H.requestTranscriptPort = () => false;
  H.cancelQueuedMessage = () => false;

  H.archive = (id) => { const s = records.get(id); if (!s) return; H.stop(id); s.isArchived = true; save(); emit({ type: 'archived', sessionId: id, session: s, alsoArchived: [] }); };
  H.unarchive = (id) => { const s = records.get(id); if (!s) return; s.isArchived = false; save(); emit({ type: 'unarchived', sessionId: id, session: s }); };
  H.delete = (id) => { H.stop(id); const r = runtime.get(id); if (r) allRuntimes.delete(r); runtime.delete(id); records.delete(id); save(); emit({ type: 'deleted', sessionId: id }); };
  H.updateSession = (id, patch) => {
    const s = records.get(id);
    if (!s || !patch || typeof patch !== 'object') return;
    if ('title' in patch) s.title = String(patch.title).slice(0, 200);
    if ('titleSource' in patch) s.titleSource = String(patch.titleSource).slice(0, 20);
    if ('isArchived' in patch) s.isArchived = !!patch.isArchived;
    if ('model' in patch) s.model = checkModel(patch.model);
    if ('effort' in patch && (patch.effort == null || /^[a-z]{1,20}$/.test(patch.effort))) s.effort = patch.effort;
    updated(id);
  };

  const out = {};
  for (const [k, fn] of Object.entries(H)) out[NS + k] = fn;
  return out;
}

module.exports = { createHandlers, stopAll };

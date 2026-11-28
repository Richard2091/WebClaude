// 会话进程层：每个会话常驻一个 claude CLI 进程，双向 stream-json 通信
// 只依赖 Node 标准库；Linux 与 Windows 通用。
// CLI 路径：环境变量 CLAUDE_CLI_PATH，默认 PATH 里的 claude
// 协议细节见 docs/protocol.md 第 5～7 节
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');

const os = require('os');
const path = require('path');
const IS_WIN = process.platform === 'win32';
const uuid = () => crypto.randomUUID();

// ---------- 找 claude CLI（Windows / macOS / Linux） ----------
// 顺序：CLAUDE_CLI_PATH → PATH → 各平台官方安装器和 npm 的常见位置
function resolveCli() {
  if (process.env.CLAUDE_CLI_PATH) return process.env.CLAUDE_CLI_PATH;
  // Windows 只认可执行文件和包装脚本，不认 PATHEXT 里的 .JS、.VBS 等
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const f = path.join(dir, 'claude' + ext.toLowerCase());
      if (isFile(f)) return f;
    }
  }
  const h = os.homedir();
  const candidates = IS_WIN
    ? [path.join(h, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || path.join(h, 'AppData', 'Roaming'), 'npm', 'claude.cmd'), path.join(h, '.claude', 'local', 'claude.exe')]
    : [path.join(h, '.local', 'bin', 'claude'), path.join(h, '.claude', 'local', 'claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude', '/usr/bin/claude'];
  return candidates.find(isFile) || 'claude';
}
function isFile(f) { try { return fs.statSync(f).isFile(); } catch { return false; } }
const CLI = resolveCli();

// Windows 上 npm 安装的是 claude.cmd 包装脚本，新版 Node 不能不经 shell 直接 spawn .cmd。
// 解析包装脚本找到真正的入口（.exe 直接跑，.js 用当前 node 跑），完全不经过 cmd.exe，
// 因为 cmd.exe 会在引号里展开 %变量%，参数一旦含用户可控内容就可能被注入命令。
function resolveWrapperTarget(cmdFile) {
  const dir = path.dirname(cmdFile);
  const found = [];
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    for (const m of text.matchAll(/%~?dp0%?\\?([^"%\r\n]+?\.(?:exe|js|cjs|mjs))/gi)) {
      if (!/^node\.exe$/i.test(path.basename(m[1]))) found.push(path.join(dir, m[1])); // npm 包装里的 node.exe 是解释器，不是 CLI
    }
  } catch {}
  found.push(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'));
  return found.find(isFile) || null;
}

// 传给 CLI 的参数只允许这些字符，防止任何平台上的参数注入（模型名、权限模式、会话 id 都在此范围内）
const SAFE_ARG = /^[A-Za-z0-9._:\-\[\]\/=]+$/;

function spawnCli(args, opts) {
  for (const a of args) if (!SAFE_ARG.test(a)) throw new Error(`拒绝启动：参数含不允许的字符：${JSON.stringify(a).slice(0, 80)}`);
  if (IS_WIN && /\.(cmd|bat)$/i.test(CLI)) {
    const target = resolveWrapperTarget(CLI);
    if (!target) throw new Error(`无法解析 ${CLI} 指向的程序，请用 CLAUDE_CLI_PATH 直接指定 claude.exe 或 cli.js`);
    return /\.exe$/i.test(target) ? spawn(target, args, opts) : spawn(process.execPath, [target, ...args], opts);
  }
  if (/\.(c|m)?js$/i.test(CLI)) return spawn(process.execPath, [CLI, ...args], opts);
  // macOS / Linux 让 CLI 自成进程组，结束时可以连同它拉起的子进程（例如 Bash 工具启动的开发服务器）一起结束
  return spawn(CLI, args, IS_WIN ? opts : { ...opts, detached: true });
}

// 结束进程树：Windows 用 taskkill /T；macOS / Linux 先给整个进程组发 SIGTERM，3 秒后还在就 SIGKILL
function killTree(p) {
  if (!p || !p.pid) return;
  if (IS_WIN) {
    if (p.exitCode !== null) return;
    try { spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
    return;
  }
  // 即使 CLI 本身已退出，进程组里可能还有它拉起的子进程，照样对整个组发信号
  const group = (s) => { try { process.kill(-p.pid, s); return true; } catch { return false; } };
  if (!group('SIGTERM')) { try { p.kill('SIGTERM'); } catch {} }
  setTimeout(() => { group('SIGKILL'); }, 3000).unref();
}

// 子进程环境：
// - 去掉宿主注入的会话级变量（本服务自己运行在另一个 Claude Code 会话里时会有），避免 CLI 以为自己是子会话或连到宿主的消息通道；
//   用户自己的 CLAUDE_CODE_* 配置（如 CLAUDE_CODE_GIT_BASH_PATH、CLAUDE_CODE_USE_BEDROCK）保留
// - 去掉本服务的 WEBCLAUDE_* 配置，防止访问口令被模型或命令读到
const HOST_SESSION_VARS = new Set(['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_FORCE_HOST_LOOP', 'CLAUDE_PREVIEW_CLASSIFIER_FLOOR',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_TERMINAL_MCP_TOOLS', 'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION', 'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_ORGANIZATION_UUID', 'CLAUDE_CODE_USER_EMAIL',
  'CLAUDE_CODE_HOST_SHORT_TEMP_DIRS', 'CLAUDE_CODE_REPORT_FINDINGS', 'CLAUDE_CODE_STARTUP_FAILURE_RESULTS',
  'CLAUDE_CODE_EMIT_STARTUP_TIMING', 'CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES', 'CLAUDE_CODE_EAGER_FLUSH']);
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (HOST_SESSION_VARS.has(k) || /^(CLAUDE_AGENT_SDK_|WEBCLAUDE_)/.test(k)) delete env[k];
  }
  return env;
}

class CliSession extends EventEmitter {
  // opts: { cliSessionId, cwd, model, permissionMode, started }
  // started=true 表示 CLI 侧已有这个会话，再次启动时用 --resume
  constructor(opts) {
    super();
    this.cliSessionId = opts.cliSessionId;
    this.cwd = opts.cwd;
    this.model = opts.model || null;
    this.permissionMode = opts.permissionMode || 'default';
    this.started = !!opts.started;
    this.turnRunning = false;
    this.permissions = new Map();   // CLI request_id -> control_request.request
    this.pendingControl = new Map(); // 我们发出的 control_request -> 回调
    this.proc = null;
    this.buf = '';
    this.stderr = '';
  }

  get alive() { return !!this.proc && this.proc.exitCode === null; }

  ensureProcess() {
    if (this.alive) return;
    if (!fs.existsSync(this.cwd)) throw new Error(`工作目录不存在：${this.cwd}`);
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio',
      '--permission-mode', this.permissionMode];
    if (this.model) args.push('--model', this.model);
    args.push(this.started ? '--resume' : '--session-id', this.cliSessionId);
    this.stderr = '';
    this.buf = '';
    const proc = spawnCli(args, { cwd: this.cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    this.emit('log', `启动 CLI：${CLI} ${args.join(' ')}（cwd=${this.cwd}）`);
    // 进程真正起来之后才算"CLI 侧已有这个会话"；启动失败时下次仍用 --session-id，而不是 --resume 一个不存在的会话
    proc.on('spawn', () => { this.started = true; this.emit('started'); });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => this.onData(d));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); this.emit('log', `[stderr] ${d.trim().slice(0, 300)}`); });
    proc.stdin.on('error', (e) => this.emit('log', `stdin 出错：${e.message}`));
    proc.on('error', (e) => {
      if (this.proc !== proc) return;
      // 启动失败（如找不到程序）时不会有 exit 事件，在这里把状态复位
      if (proc.pid === undefined || proc.exitCode !== null) { this.proc = null; this.turnRunning = false; }
      this.emit('fatal', `无法启动 claude CLI（${CLI}）：${e.message}`);
    });
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return;
      this.emit('log', `CLI 退出 code=${code} signal=${signal}`);
      this.proc = null;
      this.turnRunning = false;
      // 进程退出时，还没答复的权限请求全部作废
      for (const id of [...this.permissions.keys()]) { this.permissions.delete(id); this.emit('permissionCancelled', id); }
      this.emit('exit', { code, signal, stderr: this.stderr });
    });
  }

  onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { this.emit('log', `无法解析的输出：${line.slice(0, 200)}`); continue; }
      this.handle(msg);
    }
  }

  handle(msg) {
    if (msg.type === 'control_request') {
      if (msg.request && msg.request.subtype === 'can_use_tool') {
        this.permissions.set(msg.request_id, msg.request);
        this.emit('permission', msg.request_id, msg.request);
      } else {
        // 其他 CLI 发来的控制请求（hook 回调、MCP 消息等）：直接回复成功，避免 CLI 卡住
        this.reply(msg.request_id, {});
      }
      return;
    }
    if (msg.type === 'control_response') {
      const id = msg.response && msg.response.request_id;
      const cb = this.pendingControl.get(id);
      if (cb) { this.pendingControl.delete(id); cb(msg.response); }
      return;
    }
    if (msg.type === 'control_cancel_request') {
      if (this.permissions.delete(msg.request_id)) this.emit('permissionCancelled', msg.request_id);
      return;
    }
    if (msg.type === 'result' && !msg.parent_tool_use_id) this.turnRunning = false;
    this.emit('sdk', msg);
  }

  write(obj) {
    if (!this.alive) throw new Error('CLI 进程未运行');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  reply(requestId, response) {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  control(request, timeoutMs = 10000) {
    if (!this.alive) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = uuid();
      this.pendingControl.set(id, resolve);
      try { this.write({ type: 'control_request', request_id: id, request }); }
      catch { this.pendingControl.delete(id); return resolve(null); }
      setTimeout(() => { if (this.pendingControl.delete(id)) resolve(null); }, timeoutMs);
    });
  }

  // content：字符串或 content block 数组；priority：'later' | 'next' | undefined
  send(content, msgUuid, priority) {
    this.ensureProcess();
    const userMsg = { type: 'user', uuid: msgUuid, session_id: this.cliSessionId, parent_tool_use_id: null, message: { role: 'user', content } };
    if (priority) userMsg.priority = priority;
    this.write(userMsg);
    this.turnRunning = true;
  }

  // decision: 'once' | 'always' | 'deny'；映射规则见 docs/protocol.md 5.2
  respondPermission(cliRequestId, decision, updatedInput) {
    const req = this.permissions.get(cliRequestId);
    if (!req) return null;
    this.permissions.delete(cliRequestId);
    const input = updatedInput && typeof updatedInput === 'object' ? { ...updatedInput } : req.input;
    const feedback = input && input._feedbackMessage;
    const targetMode = input && input._targetMode;
    if (input && typeof input === 'object') { delete input._feedbackMessage; delete input._targetMode; }
    let r;
    // 只有明确的 once / always 才放行，其他任何值（拼错、缺失、协议变化）一律按拒绝处理
    if (decision !== 'once' && decision !== 'always') {
      r = feedback
        ? { behavior: 'deny', message: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n" + feedback, interrupt: false, decisionClassification: 'user_reject' }
        : { behavior: 'deny', message: `User rejected ${req.tool_name}`, interrupt: true, decisionClassification: 'user_reject' };
    } else {
      r = { behavior: 'allow', updatedInput: input, decisionClassification: decision === 'always' ? 'user_permanent' : 'user_temporary' };
      if (decision === 'always' && req.permission_suggestions) r.updatedPermissions = req.permission_suggestions;
      if (req.tool_name === 'ExitPlanMode') r.updatedPermissions = [{ type: 'setMode', mode: targetMode || 'default', destination: 'session' }];
    }
    r.toolUseID = req.tool_use_id;
    this.reply(cliRequestId, r);
    return req;
  }

  interrupt() { return this.control({ subtype: 'interrupt' }); }
  setModel(model) { this.model = model; return this.control({ subtype: 'set_model', model }); }
  setPermissionMode(mode) { this.permissionMode = mode; return this.control({ subtype: 'set_permission_mode', mode }); }

  // 先关 stdin 让 CLI 正常收尾，再结束整个进程树；immediate 用于服务退出时
  stop(immediate) {
    const p = this.proc;
    if (!p) return;
    try { p.stdin.end(); } catch {}
    if (immediate) killTree(p); else setTimeout(() => killTree(p), 1500);
  }
}

module.exports = { CliSession, CLI };

// WebClaude 服务：把 Claude 桌面版自带的 Code 标签页前端放进普通浏览器运行，后端是本机的 claude CLI
// - 静态提供 vendor/ion（由 scripts/setup.js 从用户自己的桌面版安装包解包），单页应用回退 index.html
// - 返回 index.html 时在 <head> 最前面注入 __SHIM_DATA__、shim.js 与 __DESKTOP_3P_PUBLIC_CONFIG__
// - /edge-api/* 改写为 /api/*；/api 走本地桩（仿照桌面版"第三方推理提供商"模式的协议处理器），其余 503
// - /__bridge/* 是浏览器与服务端之间的 RPC 和事件推送
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const projectRoot = path.resolve(__dirname, '..');
const vendor = path.join(projectRoot, 'vendor');
const root = path.join(vendor, 'ion');
const port = Number(process.env.WEBCLAUDE_PORT || 5183);
// 默认只监听本机；远程访问可设 WEBCLAUDE_HOST=0.0.0.0（务必保持认证开启，最好再套 HTTPS 反向代理或 Tailscale）
const host = process.env.WEBCLAUDE_HOST || '127.0.0.1';

if (!fs.existsSync(path.join(root, 'index.html')) || !fs.existsSync(path.join(vendor, 'gen', 'preload-manifest.json'))) {
  console.error('找不到前端文件。请先运行：npm run setup（会从本机的 Claude 桌面版安装包里提取前端，详见 README）');
  process.exit(1);
}
const appVersion = (() => { try { return JSON.parse(fs.readFileSync(path.join(vendor, 'version.json'), 'utf8')).version; } catch { return '0.0.0'; } })();
const logDir = path.join(projectRoot, 'logs');
fs.mkdirSync(logDir, { recursive: true });
const apiLog = path.join(logDir, 'api.log');
const shimLogFile = path.join(logDir, 'shim-calls.jsonl');

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8', '.jpg': 'image/jpeg',
};

function note(...a) {
  const line = `[${new Date().toISOString().slice(11, 23)}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log(line);
  fs.appendFileSync(apiLog, line + '\n');
}

// ---------------- 伪造的 3P 身份与 bootstrap 数据 ----------------
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(vendor, 'gen', f), 'utf8'));
const ORG = '00000000-0000-4000-8000-00000000a0a0';
const ACCT = '00000000-0000-4000-8000-00000000b0b0';
const created = '2026-01-01T00:00:00.000Z';
const organization = {
  uuid: ORG, id: 0, name: 'WebClaude', settings: {}, parent_organization_uuid: null,
  capabilities: ['chat', 'claude_pro'], billing_type: 'stripe_subscription', free_credits_status: null,
  api_disabled_reason: null, api_disabled_until: null, rate_limit_tier: null, data_retention: null, raven_type: null,
};
const memberships = [{ role: 'admin', seat_tier: 'unassigned', created_at: created, updated_at: created, organization }];
const account = {
  tagged_id: `cowork_3p_${ACCT}`, uuid: ACCT, email_address: 'cowork-3p@localhost', full_name: '', display_name: '',
  created_at: created, updated_at: created, accepted_clickwrap_versions: {}, is_verified: true, age_is_verified: true,
  memberships, workspace_memberships: [], invites: [], settings: { enabled_geolocation: false },
};
const model = (id, name, description) => ({ id, name, description });
const models = [
  model('claude-sonnet-5-5', 'Sonnet 5.5', '日常编码'),
  model('claude-opus-5-5', 'Opus 5.5', '复杂任务'),
  model('claude-haiku-5-5', 'Haiku 5.5', '快速'),
];
const modelSelectorConfig = ['cowork', 'code', 'chat'].map((id) => ({ id, models }));
const growthbookFeatures = readJson('growthbook.json');
const bootFeatures = readJson('boot-features.json');
// 强制开启 Code（CCD）相关的桌面功能：前端 Code 标签可用性要求 chillingSlothEnterprise 为 supported
for (const k of ['chillingSlothFeat', 'chillingSlothLocal', 'chillingSlothEnterprise', 'chillingSlothFolderlessStart', 'chillingSlothSshShell',
  'localSessionsWithoutGit', 'folderWorktrees', 'firstStartStatus', 'ccdPlugins', 'sessionMentions', 'inlinePastes', 'desktopTopBar', 'projects', 'trustedFolders'])
  bootFeatures[k] = { status: 'supported' };
const featureStatus = {
  chat: 'available', claude_code: 'available', claude_code_desktop: 'available', skills: 'available',
  skill_creation: 'available', tool_approval_default_always_allow: 'available', claude_code_fast_mode: 'blocked_by_platform',
  cowork: 'available', claude_code_remote_control: 'blocked_by_platform', claude_browser_extension: 'blocked_by_org_admin',
};
const currentUserAccess = { features: Object.entries(featureStatus).map(([feature, status]) => ({ feature, status })) };
const bootstrapBundle = { revision: 1, growthbookFeatures, modelSelectorConfig, accountMemberships: memberships };
function bootstrap() {
  return {
    account, current_user_access: currentUserAccess, featureFlagsOrgUuid: ORG, locale: null,
    growthbook: { features: growthbookFeatures }, model_selector_config: modelSelectorConfig, model_selector_state: undefined,
    bootstrap_push_revision: 1, install_id: ACCT, intercom_account_hash: null,
    system_prompts: { cowork_system_prompt: { value: { prompt: '' }, on: true, off: false, source: 'defaultValue', ruleId: null } },
  };
}

// ---------------- /api 桩路由表（顺序匹配） ----------------
const ok = (obj) => ({ status: 200, body: obj });
const stubs = [
  [(p) => p === '/api/bootstrap' || (p.startsWith('/api/bootstrap/') && p.endsWith('/app_start')), () => ok(bootstrap())],
  [(p) => p.startsWith('/api/bootstrap/') && p.endsWith('/current_user_access'), () => ok(currentUserAccess)],
  [(p) => p === '/api/account', () => ok(account)],
  [(p) => p === '/api/account_profile', () => ok({})],
  [(p) => p === '/api/account/settings', () => ok(account.settings)],
  [(p) => /^\/api\/organizations\/[^/]+\/model_selector_state\/[^/]+$/.test(p), () => ok({})],
  [(p) => p.startsWith('/api/organizations/') && p.endsWith('/notification/preferences'), () => ok({})],
  [(p) => p.endsWith('/plugins/list-plugins'), () => ok({ plugins: [], data: [], has_more: false })],
  [(p) => /\/marketplaces\/list-(default|account|org)-marketplaces$/.test(p), () => ok({ marketplaces: [] })],
  [(p) => p.endsWith('/dust/command_display_names'), () => ok({ results: [] })],
  [(p) => p.startsWith('/v1/code/github/'), () => ok({ branch_statuses: [] })],
  [(p) => p.startsWith('/api/event_logging/'), () => ok({})],
  [(p) => p.startsWith('/api/v2/rum'), () => ok({})],  // 前端 Datadog RUM 上报（发往同源 /api/v2/rum），吞掉
  [(p) => p === '/api/auth/logout' || p === '/api/auth/logout/all-sessions', () => ok({ success: true })],
];
const isApi = (p) => p.startsWith('/api/') || p.startsWith('/v1/');
const NOT_AVAILABLE = { error: { type: 'custom_3p_not_available', message: 'This functionality is not available in third-party mode.' } };

// ---------------- 服务端实现的桌面方法（接 claude CLI） ----------------
const bridge = require('./bridge');
const localSessions = require('./local-sessions');
const handlers = {
  ...localSessions.createHandlers({ broadcast: bridge.broadcast, log: note }),
  ...require('./fs-browse').createHandlers(),
};

// ---------------- index.html 注入 ----------------
const manifest = readJson('preload-manifest.json');
function renderIndex() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const shim = fs.readFileSync(path.join(__dirname, 'shim.js'), 'utf8');
  // 平台信息取自服务端（会话实际运行的机器），前端据此显示路径和快捷键
  const osPart = { win32: 'Windows NT 10.0; Win64; x64', darwin: 'Macintosh; Intel Mac OS X 10_15_7' }[process.platform] || 'X11; Linux x86_64';
  const data = { manifest, bootFeatures, bootstrapBundle, locale: 'zh-CN', appVersion, debugLog: LOG_SHIM_CALLS, remote: Object.keys(handlers),
    home: os.homedir(), sep: path.sep, platform: process.platform, arch: process.arch, osVersion: os.release(),
    ua: `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Claude/${appVersion} Chrome/140.0.0.0 Electron/40.0.0 Safari/537.36` };
  const esc = (s) => s.replace(/<\/script/gi, '<\\/script');
  const inject = `<script>window.__SHIM_DATA__=${esc(JSON.stringify(data))}</script><script>${esc(shim)}</script>` +
    `<script>window.__DESKTOP_3P_PUBLIC_CONFIG__={}</script>`;
  return html.replace(/<head>/i, (m) => m + inject);
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const apiCounts = new Map();
let auth;
try {
  require('./data-dir').hardenDataDir(note);
  auth = require('./auth').createAuth({ host, port, log: note });
} catch (e) { console.error('启动失败：' + e.message); process.exit(1); }

// 路径是否在 root 之内（带分隔符比较，防止 vendor/ion2 这类兄弟目录被当成 vendor/ion 下的文件）
function inside(base, f) { const rel = path.relative(base, f); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); }
const LOG_SHIM_CALLS = process.env.WEBCLAUDE_DEBUG_LOG === '1'; // 前端桌面方法调用记录，仅调试时写盘

// 兜底：单个请求或回调出错不能把整个服务带崩（服务挂了所有会话都会断）
process.on('uncaughtException', (e) => note('[未捕获异常]', e && e.stack || String(e)));
process.on('unhandledRejection', (e) => note('[未处理的拒绝]', e && e.stack || String(e)));

http.createServer((req, res) => {
  try { handle(req, res); } catch (e) {
    note('[请求出错]', req.method, req.url, e && e.stack || String(e));
    if (!res.headersSent) { try { send(res, 500, { error: '服务端出错' }); } catch {} } else { try { res.end(); } catch {} }
  }
}).listen(port, host, () => {
  note(`WebClaude 已启动（${process.platform}，监听 ${host}:${port}，claude CLI：${require('./cli-session').CLI}）`);
  console.log(auth.banner()); // 可能含令牌，只打到控制台，不写日志文件
});

function handle(req, res) {
  if (!auth.gate(req, res)) return;
  const url = new URL(req.url, 'http://x');
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: '路径编码不合法' }); }

  if (p === '/__shim/log' && req.method === 'POST') {
    return bridge.readBody(req, res, 1 << 20, (buf) => {
      if (LOG_SHIM_CALLS) { try { for (const e of JSON.parse(buf)) fs.appendFileSync(shimLogFile, JSON.stringify(e) + '\n'); } catch {} }
      send(res, 204, '');
    });
  }
  if (p === '/__shim/api-counts') return send(res, 200, Object.fromEntries(apiCounts));
  if (p === '/__bridge/events') return bridge.handleEvents(req, res);
  if (p === '/__bridge/rpc' && req.method === 'POST') return bridge.handleRpc(req, res, handlers, note);

  if (p.startsWith('/edge-api/')) p = '/api/' + p.slice(10);
  if (p.startsWith('/i18n/')) {
    const f = path.join(root, p);
    if (inside(root, f) && fs.existsSync(f) && fs.statSync(f).isFile()) return send(res, 200, fs.readFileSync(f), 'application/json');
    return send(res, 200, {});
  }
  // 会话标题：桌面版 3P 模式会本地调模型生成；这里直接取用户首条消息的开头，免得多花一次调用
  if (/\/dust\/generate_(session_title|title_and_branch)$/.test(p)) {
    return bridge.readBody(req, res, 1 << 20, (buf) => {
      const strings = [];
      const walk = (v) => { if (typeof v === 'string') strings.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
      try { walk(JSON.parse(buf)); } catch {}
      const text = strings.sort((a, b) => b.length - a.length)[0] || '新会话';
      const title = text.replace(/\s+/g, ' ').trim().slice(0, 30);
      note('[标题]', title);
      send(res, 200, { title, branch_name: 'claude/session-' + Date.now().toString(36) });
    });
  }
  if (isApi(p)) {
    if (apiCounts.has(p) || apiCounts.size < 500) apiCounts.set(p, (apiCounts.get(p) || 0) + 1);
    const hit = stubs.find(([m]) => m(p));
    if (hit) {
      const r = hit[1](req, p);
      if (!/\/v2\/rum|event_logging/.test(p)) note('[桩]', req.method, p, '->', r.status);
      return send(res, r.status, r.body);
    }
    note('[503 未桩]', req.method, req.url);
    return send(res, 503, NOT_AVAILABLE);
  }

  const file = path.join(root, p);
  if (!inside(root, file)) return send(res, 403, '');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (path.extname(p) && !p.endsWith('.html')) { note('[缺失]', p); return send(res, 404, '', 'text/plain'); }
    return send(res, 200, renderIndex(), 'text/html; charset=utf-8');
  }
  if (path.relative(root, file) === 'index.html') return send(res, 200, renderIndex(), 'text/html; charset=utf-8');
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

// 服务退出时结束所有 CLI 进程，避免留下孤儿进程
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  try { process.on(sig, () => { note(`收到 ${sig}，正在结束所有会话`); localSessions.stopAll(); setTimeout(() => process.exit(0), 1800); }); } catch {}
}

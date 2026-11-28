// 安全回归测试：覆盖崩溃、注入、开放重定向、路径穿越、撞库限速、文件权限等攻击用例，确认都被挡住且服务不会崩溃
// 用法：node test/security-test.js     （在临时端口 5194 / 5195 起实例，测完自动关闭）
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const server = path.join(root, 'server', 'index.js');
const PW = 'test-pw-' + Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
function check(name, ok, detail = '') { ok ? pass++ : failN++; console.log(`${ok ? '通过' : '失败'}  ${name}${detail ? '  ' + detail : ''}`); }

function start(env) {
  const p = spawn(process.execPath, [server], { env: { ...process.env, WEBCLAUDE_DEBUG_LOG: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.stdout.on('data', (d) => (p.out += d)); p.stderr.on('data', (d) => (p.out += d));
  return p;
}
// 原始 HTTP 请求（可自定义 Host、Cookie 等任意头，路径不做规范化）
function raw(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    if (body) req.write(body);
    req.end();
  });
}
const alive = async (port) => (await raw(port, { path: '/__login' })).status === 200 || (await raw(port, { path: '/__login', headers: { host: 'localhost' } })).status !== 0;

if (!fs.existsSync(path.join(root, 'vendor', 'ion', 'index.html'))) {
  console.error('请先运行 npm run setup（测试需要从桌面版提取的前端才能启动服务）');
  process.exit(1);
}

(async () => {
  const A = 5194, B = 5195;
  const a = start({ WEBCLAUDE_PORT: String(A), WEBCLAUDE_PASSWORD: PW });
  const b = start({ WEBCLAUDE_PORT: String(B), WEBCLAUDE_NO_AUTH: '1' });
  // 等两个实例都能响应（最多 20 秒）
  for (let i = 0; i < 80; i++) {
    const ra = await raw(A, { path: '/__login' }), rb = await raw(B, { path: '/__login', headers: { host: '127.0.0.1' } });
    if (ra.status && rb.status) break;
    await sleep(250);
  }

  // ---------- 崩溃类 ----------
  await raw(A, { path: '/epitaxy', headers: { cookie: 'a=%; webclaude_session=%E0%A4%A' } });
  check('Cookie 含非法百分号编码不崩溃', await alive(A));
  const r1 = await raw(A, { path: '/%' });
  check('路径含非法编码不崩溃（未登录）', await alive(A), `状态 ${r1.status}`);
  const r2 = await raw(B, { path: '/%', headers: { origin: 'https://evil.example', host: '127.0.0.1' } });
  check('无认证模式：外部网页请求 /% 不崩溃', await alive(B) && r2.status === 400, `状态 ${r2.status}`);

  // ---------- 登录与跳转 ----------
  const login = (next, pw = PW) => raw(A, { method: 'POST', path: '/__login', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${A}` }, body: new URLSearchParams({ password: pw, next }).toString() });
  for (const [n, want] of [['/\t/evil.example/phish', '/epitaxy'], ['//evil.example', '/epitaxy'], ['/\\evil.example', '/epitaxy'], ['https://evil.example', '/epitaxy'], ['/epitaxy/x?a=1', '/epitaxy/x?a=1']]) {
    const r = await login(n);
    check(`登录后跳转 ${JSON.stringify(n)} → ${want}`, r.headers.location === want, `实际 ${r.headers.location}`);
  }
  const rz = await login('/中文\r\n');
  check('跳转地址含中文和换行不崩溃', rz.status === 303 && await alive(A), `→ ${rz.headers.location}`);
  const cookie = String((await login('/epitaxy')).headers['set-cookie'] || '').split(';')[0];
  check('正确口令能登录', cookie.startsWith('webclaude_session='));

  // ---------- 限速：并发 30 次错误口令，最多只比对 10 次 ----------
  const results = await Promise.all(Array.from({ length: 30 }, () => login('/epitaxy', 'wrong')));
  const compared = results.filter((r) => r.status === 401).length;
  const limited = results.filter((r) => r.status === 429).length;
  check('并发撞库被限速（最多 10 次比对）', compared <= 10 && limited >= 20, `401×${compared} 429×${limited}`);

  // ---------- 已登录后的接口滥用 ----------
  const rpc = (p, args, port = A, extra = {}) => raw(port, { method: 'POST', path: '/__bridge/rpc', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, cookie, ...extra }, body: JSON.stringify({ path: p, args }) }).then((r) => ({ ...r, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() }));
  const demo = fs.mkdtempSync(path.join(require('os').tmpdir(), 'webclaude-sec-'));
  const sid = () => 'local_' + require('crypto').randomUUID();
  let r = await rpc('claude.web.LocalSessions.start', [{ sessionId: sid(), cwd: demo, message: 'x', model: 'x%CMDCMDLINE:~-1%&echo PWNED>pwned.txt&rem ' }]);
  check('模型名注入被拒绝', r.json && r.json.ok === false && !fs.existsSync(path.join(demo, 'pwned.txt')), r.json && r.json.error);
  r = await rpc('claude.web.LocalSessions.start', [{ sessionId: 'local_../../../evil', cwd: demo, message: 'x' }]);
  check('会话 id 路径穿越被拒绝', r.json && r.json.ok === false, r.json && r.json.error);
  r = await rpc('claude.web.LocalSessions.start', [{ sessionId: sid(), cwd: demo, message: 'x', permissionMode: 'rm -rf' }]);
  check('非法权限模式被拒绝', r.json && r.json.ok === false, r.json && r.json.error);
  r = await rpc('constructor', []);
  check('RPC 不能调用原型链属性', r.status === 404, `状态 ${r.status}`);
  r = await rpc('__webclaude.listDir', 'C:\\');
  check('RPC 参数必须是数组', r.status === 400, `状态 ${r.status}`);
  r = await raw(A, { method: 'POST', path: '/__bridge/rpc', headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie }, body: '{"path":"__webclaude.listDir","args":[]}' });
  check('跨站 Origin 调 RPC 被拒绝', r.status === 403, `状态 ${r.status}`);

  // ---------- 静态资源兄弟目录 ----------
  const sib = path.join(root, 'vendor', 'ion2');
  fs.mkdirSync(sib, { recursive: true });
  fs.writeFileSync(path.join(sib, 'secret.txt'), 'SECRET');
  for (const p of ['/%2e%2e%2fion2%2fsecret.txt', '/i18n/..%2f..%2fion2%2fsecret.txt']) {
    r = await raw(A, { path: p, headers: { cookie } });
    check(`读不到兄弟目录 ${p}`, !r.body.includes('SECRET'), `状态 ${r.status}`);
  }
  fs.rmSync(sib, { recursive: true, force: true });

  // ---------- 请求体上限 ----------
  r = await raw(A, { method: 'POST', path: '/__shim/log', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${A}`, cookie }, body: 'x'.repeat(2 << 20) });
  check('超大请求体返回 413', r.status === 413 || r.status === 0, `状态 ${r.status}`);

  // ---------- 数据目录权限 ----------
  const dataDir = path.join(root, 'data');
  if (process.platform === 'win32') {
    // 逐条读出 ACL 里的账户名，要求只有当前用户一个（不依赖系统语言下的组名）
    const file = path.join(dataDir, 'cookie-key');
    const acl = execFileSync('icacls', [file], { encoding: 'utf8' });
    const me = (process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : '') + process.env.USERNAME;
    const principals = acl.split(/\r?\n/).map((l, i) => (i === 0 ? l.slice(file.length) : l).trim())
      .filter((l) => /:\(/.test(l)).map((l) => l.slice(0, l.lastIndexOf(':(')).trim().toLowerCase());
    const ok = principals.length > 0 && principals.every((p) => p === me.toLowerCase());
    check('Windows：数据文件只有当前用户可访问', ok, `账户：${principals.length} 个${ok ? '' : '，含其他账户'}`);
  } else {
    const mode = (fs.statSync(dataDir).mode & 0o777).toString(8);
    check('数据目录权限为 700', mode === '700', mode);
  }

  check('测试结束时两个实例都还活着', await alive(A) && (await raw(B, { path: '/__login', headers: { host: '127.0.0.1' } })).status !== 0);
  a.kill(); b.kill();
  fs.rmSync(demo, { recursive: true, force: true });
  console.log(`\n合计：通过 ${pass}，失败 ${failN}`);
  process.exit(failN ? 1 : 0);
})();

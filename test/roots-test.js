// 测试：WEBCLAUDE_ROOTS 目录限制、新建文件夹、无认证模式的 Host 校验、非回环地址禁止关闭认证
// 用法：node test/roots-test.js
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const server = path.join(__dirname, '..', 'server', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : failN++; console.log(`${ok ? '通过' : '失败'}  ${name}${detail ? '  ' + detail : ''}`); };
const start = (env) => spawn(process.execPath, [server], { env: { ...process.env, ...env }, stdio: 'ignore' });
const req = (port, { method = 'GET', p = '/', headers = {}, body } = {}) => new Promise((resolve) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  r.on('error', () => resolve({ status: 0, body: '' }));
  if (body) r.write(body);
  r.end();
});
const rpc = (port, p, args, origin) => req(port, { method: 'POST', p: '/__bridge/rpc', headers: { 'content-type': 'application/json', host: `127.0.0.1:${port}`, origin: origin || `http://127.0.0.1:${port}` }, body: JSON.stringify({ path: p, args }) })
  .then((r) => ({ ...r, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() }));

if (!fs.existsSync(path.join(__dirname, '..', 'vendor', 'ion', 'index.html'))) {
  console.error('请先运行 npm run setup（测试需要从桌面版提取的前端才能启动服务）');
  process.exit(1);
}

(async () => {
  const P = 5192;
  const allowed = fs.mkdtempSync(path.join(os.tmpdir(), 'webclaude-roots-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'webclaude-outside-'));

  const a = spawn(process.execPath, [server], { env: { ...process.env, WEBCLAUDE_NO_AUTH: '1', WEBCLAUDE_HOST: '0.0.0.0', WEBCLAUDE_PORT: '5191' }, stdio: 'ignore' });
  await new Promise((r) => a.on('exit', r));
  check('非回环地址不允许关闭认证', a.exitCode === 1);

  const b = start({ WEBCLAUDE_NO_AUTH: '1', WEBCLAUDE_PORT: String(P), WEBCLAUDE_ROOTS: allowed });
  for (let i = 0; i < 80 && !(await req(P, { p: '/__login', headers: { host: '127.0.0.1' } })).status; i++) await sleep(250);

  let r = await rpc(P, '__webclaude.listDir', []);
  check('默认打开允许的目录', r.json && r.json.ok && fs.realpathSync(r.json.value.path) === fs.realpathSync(allowed) && r.json.value.parent === null);
  r = await rpc(P, '__webclaude.listDir', [outside]);
  check('不能浏览允许范围之外的目录', r.json && r.json.ok === false, r.json && r.json.error);
  r = await rpc(P, '__webclaude.makeDir', [allowed, '新建测试']);
  check('能在允许的目录里新建文件夹', r.json && r.json.ok && fs.existsSync(path.join(allowed, '新建测试')));
  r = await rpc(P, '__webclaude.makeDir', [allowed, '../逃逸']);
  check('非法文件夹名被拒绝', r.json && r.json.ok === false);
  r = await rpc(P, 'claude.web.LocalSessions.start', [{ cwd: outside, message: 'x', sessionId: 'local_00000000-0000-4000-8000-000000000001' }]);
  check('不能在允许范围之外开会话', r.json && r.json.ok === false, r.json && r.json.error);
  r = await rpc(P, 'claude.web.LocalSessions.start', [{ cwd: allowed, message: 'x', sessionId: 'local_00000000-0000-4000-8000-000000000002', permissionMode: 'bypassPermissions' }]);
  check('设了目录限制时不允许跳过权限确认', r.json && r.json.ok === false, r.json && r.json.error);
  r = await req(P, { p: '/epitaxy', headers: { host: 'evil.example:' + P } });
  check('无认证模式拒绝伪造的 Host（防 DNS 重绑定）', r.status === 403, `状态 ${r.status}`);
  r = await rpc(P, '__webclaude.listDir', [], 'https://evil.example');
  check('无认证模式拒绝跨站 Origin', r.status === 403, `状态 ${r.status}`);

  b.kill();
  await sleep(300);
  fs.rmSync(allowed, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  console.log(`\n合计：通过 ${pass}，失败 ${failN}`);
  process.exit(failN ? 1 : 0);
})();

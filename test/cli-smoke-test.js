// 冒烟测试（会真的调用 claude CLI，消耗少量用量）：发一条需要写文件的消息，自动批准一次权限请求，检查完整流程
// 用法：node test/cli-smoke-test.js [工作目录]      （默认在临时目录里跑；CLI 路径可用 CLAUDE_CLI_PATH 指定）
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { CliSession, CLI } = require('../server/cli-session');

const cwd = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'webclaude-smoke-'));
const s = new CliSession({ cliSessionId: crypto.randomUUID(), cwd, model: 'haiku', permissionMode: 'default' });
const seen = {};
let asked = false;
console.log(`CLI：${CLI}\n工作目录：${cwd}`);
s.on('log', (l) => /stderr|退出|启动/.test(l) && console.log('[日志]', l.slice(0, 160)));
s.on('fatal', (e) => { console.log('启动失败：', e); process.exit(1); });
s.on('permission', (cliId, req) => {
  asked = true;
  console.log('[权限请求]', req.tool_name, JSON.stringify(req.input).slice(0, 100));
  s.respondPermission(cliId, 'once');
});
s.on('sdk', (m) => {
  const k = m.type + (m.subtype ? '/' + m.subtype : '');
  seen[k] = (seen[k] || 0) + 1;
  if (m.type === 'result') {
    const file = path.join(cwd, 'hello.txt');
    const ok = asked && fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('你好');
    console.log('[结果]', m.subtype, (m.result || '').slice(0, 60));
    console.log('[消息类型统计]', JSON.stringify(seen));
    console.log(ok ? '\n通过：权限请求已批准，文件已写入' : '\n失败：没有出现权限请求或文件没写入');
    s.stop();
    setTimeout(() => process.exit(ok ? 0 : 1), 500);
  }
});
s.send('用 Write 工具在当前目录创建 hello.txt，内容是“你好”。完成后只回复“好了”。', crypto.randomUUID());

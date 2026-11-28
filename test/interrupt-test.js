// 冒烟测试（会真的调用 claude CLI，消耗少量用量）：开始输出后发中断，确认本轮结束且之后还能继续对话
// 用法：node test/interrupt-test.js [工作目录]
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { CliSession } = require('../server/cli-session');

const cwd = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'webclaude-interrupt-'));
const s = new CliSession({ cliSessionId: crypto.randomUUID(), cwd, model: 'haiku', permissionMode: 'default' });
let deltas = 0, interrupted = false, results = 0;
s.on('fatal', (e) => { console.log('启动失败：', e); process.exit(1); });
s.on('sdk', async (m) => {
  if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && ++deltas === 3 && !interrupted) {
    interrupted = true;
    const t = Date.now();
    const r = await s.interrupt();
    console.log('[中断应答]', r ? r.subtype : '无应答', Date.now() - t, 'ms');
  }
  if (m.type === 'result') {
    results++;
    console.log('[结果]', results, m.subtype, (m.result || '').slice(0, 40));
    if (results === 1) s.send('只回复：继续正常', crypto.randomUUID());
    else {
      const ok = interrupted && m.subtype === 'success';
      console.log(ok ? '\n通过：中断后能继续对话' : '\n失败');
      s.stop();
      setTimeout(() => process.exit(ok ? 0 : 1), 500);
    }
  }
});
s.send('从 1 数到 300，每个数字单独一行，不要省略。', crypto.randomUUID());

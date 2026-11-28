// 数据目录 data/（访问令牌、Cookie 签名密钥、会话记录）：只允许当前用户访问
// - macOS / Linux：目录 0700、文件 0600
// - Windows：mode 参数无效，用 icacls 去掉继承来的权限，只授予当前用户完全控制
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DATA_DIR = path.join(__dirname, '..', 'data');

function hardenDataDir(log) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
    try {
      // 1. 目录本身：断开继承，只给当前用户完全控制，并让新建的子文件/子目录继承这一条
      execFileSync('icacls', [DATA_DIR, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '/Q'], { stdio: 'ignore', windowsHide: true });
      // 2. 已有文件：重置为"只继承目录的权限"（不能对文件用 /T 套用带 (OI)(CI) 的授权，那样文件会变成没有任何权限）
      if (fs.readdirSync(DATA_DIR).length) {
        execFileSync('icacls', [path.join(DATA_DIR, '*'), '/reset', '/T', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
      }
    } catch (e) {
      log && log(`[警告] 无法收紧 ${DATA_DIR} 的访问权限（icacls 失败：${e.message}）。本机其他账户可能读到访问令牌。`);
    }
    return;
  }
  try {
    fs.chmodSync(DATA_DIR, 0o700);
    for (const f of fs.readdirSync(DATA_DIR)) { try { fs.chmodSync(path.join(DATA_DIR, f), 0o600); } catch {} }
  } catch {}
}

function writePrivate(file, content) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const f = path.join(DATA_DIR, file);
  fs.writeFileSync(f, content, { mode: 0o600 });
  if (process.platform !== 'win32') { try { fs.chmodSync(f, 0o600); } catch {} }
  return f;
}

module.exports = { DATA_DIR, hardenDataDir, writePrivate };

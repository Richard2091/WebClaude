// 服务端目录浏览（给网页版文件夹选择器用）
// 可选限制：环境变量 WEBCLAUDE_ROOTS（多个路径用系统路径分隔符分隔，Linux 为 ":"，Windows 为 ";"），
// 设置后只能浏览、新建、并在这些目录之内开会话。
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOTS = (process.env.WEBCLAUDE_ROOTS || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(p));

// 比较路径前先取真实路径（realpath.native 会解析符号链接/junction，并在 Windows、macOS 上返回磁盘上的真实大小写），
// 因此 macOS 上不用再转小写，区分大小写的卷也不会误判；Windows 仍按不区分大小写比较
function norm(p) { return process.platform === 'win32' ? p.toLowerCase() : p; }
function real(p) {
  try { return fs.realpathSync.native(p); } catch {}
  // 路径还不存在（例如要新建的文件夹）：解析已存在的上级目录，再拼上剩下的部分
  const parent = path.dirname(p);
  if (parent === p) return path.resolve(p);
  return path.join(real(parent), path.basename(p));
}
function within(base, p) {
  const rel = path.relative(norm(base), norm(p));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// 路径是否在允许范围内（未设置 WEBCLAUDE_ROOTS 时一律允许）
function isAllowed(p) {
  if (!ROOTS.length) return true;
  const rp = real(path.resolve(p));
  return ROOTS.some((r) => within(real(r), rp));
}

function assertAllowed(p) {
  if (!isAllowed(p)) throw new Error(`不允许访问该目录：${p}（服务端设置了 WEBCLAUDE_ROOTS）`);
}

// 根目录列表缓存 30 秒：Windows 上逐个探测盘符时，断开的网络映射盘可能卡住好几秒
let rootsCache = null;
function roots() {
  if (rootsCache && Date.now() - rootsCache.at < 30000) return rootsCache.list;
  const list = computeRoots();
  rootsCache = { at: Date.now(), list };
  return list;
}
function computeRoots() {
  if (ROOTS.length) return ROOTS.map((p) => ({ name: p, path: p }));
  if (process.platform === 'win32') {
    const out = [];
    for (let c = 67; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; if (fs.existsSync(d)) out.push({ name: d, path: d }); }
    return out;
  }
  const out = [{ name: '/', path: '/' }];
  // macOS 外接磁盘、Linux 常见挂载点
  for (const base of process.platform === 'darwin' ? ['/Volumes'] : ['/mnt', '/media']) {
    try {
      for (const d of fs.readdirSync(base, { withFileTypes: true })) {
        const full = path.join(base, d.name);
        try { if (fs.statSync(full).isDirectory()) out.push({ name: full, path: full }); } catch {}
      }
    } catch {}
  }
  return out;
}

function defaultDir() {
  if (ROOTS.length) return ROOTS[0];
  return os.homedir();
}

function listDir(dirPath) {
  if (dirPath != null && typeof dirPath !== 'string') throw new Error('路径必须是文本');
  const p = path.resolve(dirPath || defaultDir());
  assertAllowed(p);
  let st;
  try { st = fs.statSync(p); } catch { throw new Error(`目录不存在：${p}`); }
  if (!st.isDirectory()) throw new Error(`不是目录：${p}`);
  const entries = [];
  for (const d of fs.readdirSync(p, { withFileTypes: true })) {
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) { try { isDir = fs.statSync(path.join(p, d.name)).isDirectory(); } catch { isDir = false; } }
    if (!isDir) continue;
    const full = path.join(p, d.name);
    if (!isAllowed(full)) continue;
    entries.push({ name: d.name, path: full, hidden: d.name.startsWith('.') || d.name.startsWith('$') });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base' }));
  const parent = path.dirname(p);
  return {
    path: p, sep: path.sep, home: os.homedir(),
    parent: parent !== p && isAllowed(parent) ? parent : null,
    isGitRepo: fs.existsSync(path.join(p, '.git')),
    entries, roots: roots(),
  };
}

function makeDir(parentPath, name) {
  name = String(name || '').trim();
  if (!name || /[\\/:*?"<>|\0]/.test(name) || name === '.' || name === '..') throw new Error('文件夹名称不合法');
  const parent = real(path.resolve(String(parentPath)));
  assertAllowed(parent);
  const p = path.join(parent, name);
  assertAllowed(p);
  if (fs.existsSync(p)) throw new Error(`已存在：${p}`);
  fs.mkdirSync(p);
  return p;
}

function createHandlers() {
  return {
    '__webclaude.listDir': listDir,
    '__webclaude.makeDir': makeDir,
  };
}

module.exports = { createHandlers, isAllowed, assertAllowed, ROOTS };

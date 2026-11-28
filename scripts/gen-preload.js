// 在 node vm 中以伪造的 electron 执行桌面版的 preload（mainView.js），捕获 exposeInMainWorld 暴露的对象结构
// 返回 { 全局名: 结构 }，函数记作 "fn"，sendSync 方法记作 "sync"。由 scripts/setup.js 调用。
const fs = require('fs'), path = require('path'), vm = require('vm');
function genPreload(appDir) {
const src = fs.readFileSync(path.join(appDir, '.vite', 'build', 'mainView.js'), 'utf8');
const exposed = {}, calls = [];
const ipcRenderer = new Proxy({}, { get: (_, k) => (...a) => { calls.push([k, a[0]]); if (k === 'sendSync') return { result: null }; if (k === 'invoke') return Promise.resolve(null); } });
const frame = { frameToken: 'x', routingId: 1, insertCSS() {}, setZoomFactor() {}, getZoomFactor: () => 1 };
frame.top = frame;
const electron = {
  ipcRenderer, webFrame: frame,
  contextBridge: { exposeInMainWorld: (k, v) => { exposed[k] = v; }, executeInMainWorld: () => {} },
  webUtils: { getPathForFile: () => '' },
};
const window = {
  location: { href: 'app://localhost/epitaxy', origin: 'app://localhost', ancestorOrigins: [] , hostname: 'localhost'},
  origin: 'app://localhost', addEventListener() {}, removeEventListener() {}, opener: null,
};
const sandbox = {
  // 只给 preload 伪造的 electron 和几个无副作用的内置模块，不给 fs、child_process、net 等
  // （vm 不是安全边界，所以 setup 只应使用官方安装目录里的文件）
  window, require: (m) => {
    if (m.startsWith('electron')) return electron;
    const name = m.replace(/^node:/, '');
    if (['path', 'url', 'events', 'util', 'buffer', 'string_decoder', 'querystring'].includes(name)) return require(name);
    return {};
  },
  process: { isMainFrame: true, argv: [], platform: process.platform, env: {}, versions: { electron: '40.0.0', chrome: '140' }, type: 'renderer', once() {}, on() {} },
  performance: { mark() {}, measure() {}, now: () => 0 }, console, URL, TextDecoder, TextEncoder, URLSearchParams, structuredClone, MessageChannel: class { constructor(){ this.port1={postMessage(){},start(){},addEventListener(){}}; this.port2=this.port1; } }, atob, btoa, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  document: { addEventListener() {}, readyState: 'complete', documentElement: { classList: { add() {} } } },
  navigator: { userAgent: 'Claude/7.37095.0 Electron/40' }, Promise, Error, crypto: globalThis.crypto,
};
sandbox.globalThis = sandbox; sandbox.global = sandbox; sandbox.self = sandbox;
Object.assign(window, { document: sandbox.document, navigator: sandbox.navigator });
try { vm.runInNewContext(src, sandbox, { filename: 'mainView.js' }); } catch (e) { console.error('执行出错：', e.message); }
function shape(v, depth = 0) {
  if (typeof v === 'function') return src.includes(v.toString()) && /sendSync/.test(v.toString()) ? 'sync' : 'fn';
  if (v && typeof v === 'object' && depth < 4) { const o = {}; for (const k of Object.keys(v)) o[k] = shape(v[k], depth + 1); return o; }
  return v === undefined ? 'undefined' : JSON.parse(JSON.stringify(v));
}
const out = {}; for (const [k, v] of Object.entries(exposed)) out[k] = shape(v);
if (!out['claude.web']) throw new Error('没有从 preload 中得到 claude.web 接口，桌面版结构可能已变化');
return out;
}
module.exports = { genPreload };

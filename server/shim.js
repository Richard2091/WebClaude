// 桌面 preload 模拟层（shim）：在普通浏览器里伪装成 Claude 桌面版主窗口
// 由 server/index.js 内联到 index.html <head> 最前面，必须同步执行、先于任何模块脚本。
// 依赖服务端先注入的 window.__SHIM_DATA__ = { manifest, bootFeatures, bootstrapBundle, ua }
(function () {
  'use strict';
  var D = window.__SHIM_DATA__ || {};
  var manifest = D.manifest || {};
  var log = (window.__shimLog = []);
  var counts = (window.__shimCounts = {});
  var pending = [];

  // ---------- 1. 改写 UA：前端靠 "Claude/<版本>" 与 " Electron/" 判定桌面版 ----------
  var ua = D.ua || (navigator.userAgent.replace(/ Safari\//, ' Claude/' + (D.appVersion || '0.0.0') + ' Electron/40.0.0 Safari/'));
  try { Object.defineProperty(Navigator.prototype, 'userAgent', { get: function () { return ua; }, configurable: true }); } catch (e) {}
  try { Object.defineProperty(navigator, 'userAgent', { get: function () { return ua; }, configurable: true }); } catch (e) {}

  // ---------- 2. 调用记录 ----------
  function record(path, args, kind) {
    counts[path] = (counts[path] || 0) + 1;
    var entry = { t: Math.round(performance.now()), load: window.__shimLoadId, path: path, kind: kind, args: safeArgs(args) };
    log.push(entry);
    if (log.length > 5000) log.shift();
    if (D.debugLog) pending.push(entry);
    try { console.debug('[shim]', path, args); } catch (e) {}
  }
  function safeArgs(args) {
    try {
      return JSON.parse(JSON.stringify(Array.prototype.slice.call(args, 0), function (k, v) {
        if (typeof v === 'function') return '[函数]';
        if (typeof v === 'string' && v.length > 2000) return v.slice(0, 2000) + '…';
        return v;
      }));
    } catch (e) { return ['[不可序列化]']; }
  }
  // 调试模式（服务端设了 WEBCLAUDE_DEBUG_LOG=1）下定期把调用记录发给服务端；平时只留在浏览器内存里
  if (D.debugLog) setInterval(function () {
    if (!pending.length) return;
    var batch = pending.splice(0, pending.length);
    try { fetch('/__shim/log', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch), keepalive: true }); } catch (e) {}
  }, 700);

  // 捕获前端错误，一并发给服务端（设置 WEBCLAUDE_DEBUG_LOG=1 时写入 logs/shim-calls.jsonl）
  var loadId = (window.__shimLoadId = Date.now().toString(36));
  function pushErr(msg, stack) { pending.push({ t: Math.round(performance.now()), load: loadId, kind: 'error', path: String(msg).slice(0, 500), args: [String(stack || '').slice(0, 1500)] }); }
  window.addEventListener('error', function (e) { pushErr(e.message, e.error && e.error.stack); });
  window.addEventListener('unhandledrejection', function (e) { var r = e.reason; pushErr('未处理拒绝: ' + (r && r.message || r), r && r.stack); });
  var origErr = console.error;
  console.error = function () { try { pushErr('console.error: ' + Array.prototype.map.call(arguments, function (a) { return a && a.message ? a.message : (typeof a === 'string' ? a : JSON.stringify(a)); }).join(' '), (arguments[0] && arguments[0].stack) || (arguments[1] && arguments[1].stack) || ''); } catch (e) {} return origErr.apply(console, arguments); };

  // ---------- 3. 事件总线：shim 可以主动向前端推送事件（onXxx 订阅者） ----------
  var listeners = {};
  function subscribe(path, cb) {
    (listeners[path] = listeners[path] || []).push(cb);
    return function () { var a = listeners[path] || []; var i = a.indexOf(cb); if (i >= 0) a.splice(i, 1); };
  }
  window.__shimEmit = function (path) {
    var args = Array.prototype.slice.call(arguments, 1);
    (listeners[path] || []).slice().forEach(function (cb) { try { cb.apply(null, args); } catch (e) { console.error('[shim] 事件回调出错', path, e); } });
    return (listeners[path] || []).length;
  };
  window.__shimListeners = listeners;

  // ---------- 3b. 服务端桥接：清单里的方法走 RPC，服务端事件经 SSE 推送 ----------
  var remote = {};
  (D.remote || []).forEach(function (p) { remote[p] = true; });
  function rpc(path, args) {
    return fetch('/__bridge/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: path, args: args }) })
      .then(function (r) { return r.json(); })
      .then(function (r) { if (!r.ok) { console.warn('[shim] RPC 失败', path, r.error); throw new Error(r.error); } return r.value; });
  }
  window.__shimRpc = rpc;
  function connectEvents() {
    var es = new EventSource('/__bridge/events');
    es.onmessage = function (e) {
      try { var m = JSON.parse(e.data); window.__shimEmit.apply(null, [m.path].concat(m.args || [])); } catch (err) { console.error('[shim] 事件处理出错', err); }
    };
    es.onerror = function () { console.warn('[shim] 事件通道断开，浏览器会自动重连'); };
  }
  if (D.remote && D.remote.length) connectEvents();

  // ---------- 3c. 网页版文件夹选择器 ----------
  var homePath = D.home || '/';
  var sep = D.sep || '/';
  var pickerOpen = null;
  function openFolderPicker(title) {
    if (pickerOpen) return pickerOpen;
    pickerOpen = new Promise(function (resolve) {
      var dark = document.documentElement.getAttribute('data-mode') === 'dark' ||
        (document.documentElement.getAttribute('data-mode') !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
      var c = dark
        ? { bg: '#262624', fg: '#ececec', sub: '#a3a29d', line: 'rgba(255,255,255,.1)', hover: 'rgba(255,255,255,.06)', sel: 'rgba(217,119,87,.18)', btn: '#ececec', btnFg: '#262624' }
        : { bg: '#ffffff', fg: '#1f1e1d', sub: '#73726c', line: 'rgba(0,0,0,.1)', hover: 'rgba(0,0,0,.04)', sel: 'rgba(217,119,87,.14)', btn: '#1f1e1d', btnFg: '#ffffff' };
      var wrap = document.createElement('div');
      wrap.setAttribute('data-webclaude-folder-picker', '');
      wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font:14px/1.45 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;';
      wrap.innerHTML =
        '<div role="dialog" aria-modal="true" style="width:min(560px,92vw);height:min(560px,86vh);display:flex;flex-direction:column;background:' + c.bg + ';color:' + c.fg + ';border:1px solid ' + c.line + ';border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.25);overflow:hidden">' +
        '<div style="padding:16px 18px 8px;font-weight:600;font-size:15px" data-r="title"></div>' +
        '<div style="display:flex;gap:6px;padding:0 18px 10px;align-items:center">' +
        '<button data-r="up" title="上一级" style="' + iconBtn(c) + '">↑</button>' +
        '<button data-r="home" title="主目录" style="' + iconBtn(c) + '">⌂</button>' +
        '<select data-r="roots" title="磁盘 / 根目录" style="height:30px;border:1px solid ' + c.line + ';border-radius:8px;background:transparent;color:inherit;padding:0 6px"></select>' +
        '<input data-r="path" spellcheck="false" style="flex:1;min-width:0;height:30px;border:1px solid ' + c.line + ';border-radius:8px;background:transparent;color:inherit;padding:0 10px;font:13px ui-monospace,Consolas,monospace" />' +
        '</div>' +
        '<div data-r="list" style="flex:1;overflow:auto;border-top:1px solid ' + c.line + ';border-bottom:1px solid ' + c.line + ';padding:4px 8px"></div>' +
        '<div data-r="err" style="color:#c4472f;padding:6px 18px 0;min-height:0;font-size:13px"></div>' +
        '<div style="display:flex;gap:8px;padding:12px 18px;align-items:center">' +
        '<label style="display:flex;gap:6px;align-items:center;color:' + c.sub + ';font-size:13px;cursor:pointer"><input data-r="hidden" type="checkbox"/>显示隐藏文件夹</label>' +
        '<span style="flex:1"></span>' +
        '<button data-r="mk" style="' + textBtn(c) + '">新建文件夹</button>' +
        '<button data-r="cancel" style="' + textBtn(c) + '">取消</button>' +
        '<button data-r="ok" style="' + textBtn(c) + 'background:' + c.btn + ';color:' + c.btnFg + ';border-color:' + c.btn + '">选择此文件夹</button>' +
        '</div></div>';
      function q(r) { return wrap.querySelector('[data-r="' + r + '"]'); }
      q('title').textContent = '选择工作文件夹';
      var cur = null, showHidden = false;
      function done(v) {
        document.removeEventListener('keydown', onKey, true);
        wrap.remove();
        pickerOpen = null;
        resolve(v);
      }
      function onKey(e) {
        if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); done(null); }
      }
      function setErr(m) { q('err').textContent = m || ''; q('err').style.paddingBottom = m ? '2px' : '0'; }
      function render() {
        var list = q('list');
        list.innerHTML = '';
        var items = cur.entries.filter(function (e) { return showHidden || !e.hidden; });
        if (!items.length) {
          var empty = document.createElement('div');
          empty.textContent = '（没有子文件夹）';
          empty.style.cssText = 'color:' + c.sub + ';padding:14px 10px';
          list.appendChild(empty);
        }
        items.forEach(function (e) {
          var row = document.createElement('div');
          row.textContent = '📁  ' + e.name;
          row.title = '单击进入，双击直接选择';
          row.style.cssText = 'padding:6px 10px;border-radius:8px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis' + (e.hidden ? ';color:' + c.sub : '');
          row.onmouseenter = function () { row.style.background = c.hover; };
          row.onmouseleave = function () { row.style.background = ''; };
          row.onclick = function () { go(e.path); };
          row.ondblclick = function () { done(e.path); };
          list.appendChild(row);
        });
        q('path').value = cur.path;
        q('up').disabled = !cur.parent;
        q('up').style.opacity = cur.parent ? '1' : '.4';
        var sel = q('roots');
        sel.innerHTML = '';
        cur.roots.forEach(function (r) {
          var o = document.createElement('option');
          o.value = r.path; o.textContent = r.name;
          if (cur.path.toLowerCase().indexOf(r.path.toLowerCase()) === 0) o.selected = true;
          sel.appendChild(o);
        });
      }
      function go(p) {
        setErr('');
        return rpc('__webclaude.listDir', [p]).then(function (r) { cur = r; render(); }, function (e) { setErr(e.message); });
      }
      q('up').onclick = function () { if (cur && cur.parent) go(cur.parent); };
      q('home').onclick = function () { go(cur && cur.home || homePath); };
      q('roots').onchange = function () { go(q('roots').value); };
      q('path').onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); go(q('path').value.trim()); } };
      q('hidden').onchange = function () { showHidden = q('hidden').checked; render(); };
      q('cancel').onclick = function () { done(null); };
      q('ok').onclick = function () { if (cur) done(cur.path); };
      q('mk').onclick = function () {
        var name = prompt('新文件夹名称');
        if (!name) return;
        rpc('__webclaude.makeDir', [cur.path, name]).then(function (p) { go(p); }, function (e) { setErr(e.message); });
      };
      wrap.addEventListener('mousedown', function (e) { if (e.target === wrap) done(null); });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(wrap);
      go(D.lastPickedDir || homePath).then(function () { if (!cur) go(homePath); });
      void title;
    }).then(function (p) { if (p) D.lastPickedDir = p; return p; });
    return pickerOpen;
  }
  function iconBtn(c) { return 'width:30px;height:30px;border:1px solid ' + c.line + ';border-radius:8px;background:transparent;color:inherit;cursor:pointer;font-size:15px;'; }
  function textBtn(c) { return 'height:32px;padding:0 14px;border:1px solid ' + c.line + ';border-radius:8px;background:transparent;color:inherit;cursor:pointer;font:inherit;'; }
  window.__shimOpenFolderPicker = openFolderPicker;

  // ---------- 4. 假数据与按方法定制的实现 ----------
  var now = Date.now();
  var sessions = (window.__shimSessions = {});  // 本地会话的内存仓库
  var bootstrapState = {
    configured: false, url: undefined, origin: undefined, health: 'never',
    installId: 'webclaude-install',
    bootstrapBundle: D.bootstrapBundle,
  };
  var stores = {
    'claude.settings.Custom3pSetup.bootstrapStateStore': bootstrapState,
    'claude.settings.Custom3pSetup.hybridTransitionStore': { state: 'idle' },
    'claude.web.AutoUpdater.updaterStateStore': { status: 'idle' },
    'claude.web.BrowserNavigation.navigationStateStore': { canGoBack: false, canGoForward: false },
    'claude.web.ManagedConfig.managedRendererConfigStore': {},
    'claude.web.WindowState.hostPowerStore': { onBattery: false },
    'claude.web.WindowState.compositingStore': { software: false },
    'claude.web.CliSessionImport.cliImportStore': { seq: 0, stage: 'closed' },
    'claude.web.Launch.activeServersStore': [],
    'claude.settings.SupportBundle.supportBundleStateStore': { stage: 'closed' },
    // 页面弹窗（原生菜单/下拉等）状态。前端启动时先悲观地假设 {up:true, changes:-1}（"有弹窗盖着"），
    // 只有拿到 changes > -1 的真实状态才会解除；返回 {} 会让 up 永远为 true，
    // 权限卡片的防误触逻辑（shared-3 的 CC() 里 rS().up）就把所有真实点击判为 "app_left" 拒绝。
    'claude.web.PagePopups.pagePopupStore': { watched: true, up: false, changes: 0 },
  };
  var sid = 0;
  function newSessionId() { sid++; return 'local_webclaude' + String(sid).padStart(4, '0'); }

  var overrides = {
    'claude.settings.AppFeatures.getSupportedFeatures': function () { return D.bootFeatures || {}; },
    'claude.settings.AppPreferences.getPreferences': function () { return D.preferences || {}; },
    'claude.settings.AppConfig.getAppConfig': function () { return {}; },
    'claude.settings.DesktopInfo.getSystemInfo': function () { return { platform: D.platform || 'linux', arch: D.arch || 'x64', appVersion: D.appVersion || '0.0.0', osVersion: D.osVersion || '' }; },
    'claude.settings.DesktopInfo.getDefaultBrowserName': function () { return null; },
    'claude.web.ClaudeCode.getStatus': function () { return D.claudeCodeStatus || { status: 'ready', version: '2.1.0' }; },
    'claude.web.ClaudeCode.prepare': function () { return D.claudeCodeStatus || { status: 'ready', version: '2.1.0' }; },
    'claude.web.ClaudeCode.checkGitAvailable': function () { return true; },
    'claude.web.ClaudeCode.isRoutedToCloudProvider': function () { return false; },
    'claude.web.LocalAgentModeSessions.getSessionList': function () { return { sessions: [], restPending: false }; },
    'claude.web.LocalAgentModeSessions.getAll': function () { return []; },
    'claude.settings.ClaudeAiImport.listEarlierIds': function () { return { projects: {}, sessions: {} }; },
    'claude.web.LimitAutoResume.getLimitAutoResumeState': function () { return { seq: 0, windows: [], hostOwns: false, offByOrg: false }; },
    'claude.web.LocalSessions.getSSHHostCommands': function () { return { entries: [] }; },
    'claude.web.LocalSessions.checkTrust': function () { return { trusted: true, sources: [] }; },
    // 选文件夹：桌面版弹系统对话框；这里换成网页内的选择器，目录由服务端列出
    'claude.web.FileSystem.browseFolder': function (title) { return openFolderPicker(title); },
    'claude.web.FileSystem.browseFolders': function (title) { return openFolderPicker(title).then(function (p) { return p ? [p] : null; }); },
    'claude.settings.FilePickers.getDirectoryPath': function () { return openFolderPicker().then(function (p) { return p ? [p] : []; }); },
    'claude.web.LocalSessions.listRemoteFileDownloads': function () { return { revision: 1, downloads: [] }; },
    'claude.web.LocalSessions.getAll': function () { return Object.values(sessions); },
    'claude.web.LocalSessions.getSessionList': function () { return { sessions: Object.values(sessions), loadGeneration: 1, archivedPending: false, restPending: false }; },
    'claude.web.LocalSessions.loadArchivedSessions': function () { return []; },
    'claude.web.LocalSessions.getSession': function (id) { return sessions[id] || null; },
    'claude.web.LocalSessions.getDetectedProjects': function () { return []; },
    'claude.web.LocalSessions.getTranscript': function () { return []; },
    'claude.web.LocalSessions.getSupportedCommands': function () { return []; },
    'claude.web.LocalSessions.getAgents': function () { return []; },
    'claude.web.LocalSessions.getDefaultPermissionMode': function () { return 'default'; },
    'claude.web.LocalSessions.getInstalledEditors': function () { return []; },
    'claude.web.LocalSessions.getSSHConfigs': function () { return []; },
    'claude.web.LocalSessions.getTrustedSSHHosts': function () { return []; },
    'claude.web.LocalSessions.listWslDistros': function () { return []; },
    'claude.web.LocalSessions.start': function (opts) {
      var id = (opts && opts.sessionId) || newSessionId();  // 前端自带 local_<uuid>，优先沿用
      var s = { sessionId: id, id: id, title: (opts && (opts.title || opts.message || opts.prompt)) ? String(opts.title || opts.message || opts.prompt).slice(0, 40) : '新会话', cwd: (opts && opts.cwd) || homePath, createdAt: Date.now(), lastActivityAt: Date.now(), status: 'idle', isArchived: false };
      sessions[id] = s;
      return { sessionId: id, id: id };
    },
    'claude.web.LocalSessions.sendMessage': function () { return { ok: true }; },
    'claude.web.LocalSessionEnvironment.get': function () { return null; },
    'claude.web.LocalSessionPresets.load': function () { return []; },
    'claude.web.CCDScheduledTasks.getAllScheduledTasks': function () { return []; },
    'claude.web.GitState.getGitStateSnapshot': function () { return {}; },
    'claude.web.FileSystem.getSystemPath': function (k) { return homePath + (k ? sep + k : ''); },
    'claude.web.AutoUpdater.getRunningLocalSessionCount': function () { return 0; },
    'claude.web.AutoUpdater.getRunningLocalSessions': function () { return []; },
    'claude.web.WebBuild.getWebBuild': function () { return null; },
    'electronIntl.getInitialLocale': function () { return D.locale || 'zh-CN'; },
    // 窗口状态：前端在"窗口未激活且页面无焦点"时会忽略真实点击（防误触），所以要报告为激活
    'claude.web.WindowState.getWindowActive': function () { return true; },
    'claude.web.WindowState.getKeptHidden': function () { return false; },
  };
  window.__shimOverrides = overrides;

  function defaultFor(name) {
    if (/^(list|getAll)/.test(name) || /(List|s)$/.test(name) && /^get/.test(name) && !/Status$|Settings$|Stats$|Options$|Details$|Access$|Progress$/.test(name)) return [];
    if (/^(is|has|can|should|was|check)[A-Z]/.test(name)) return false;
    return null;
  }

  // ---------- 5. 依据 preload 清单生成命名空间对象 ----------
  function makeMethod(path, name, kind) {
    var isEvent = /^on[A-Z]/.test(name) && kind === 'fn';
    if (name === 'onStateChange') isEvent = true;
    if (isEvent) {
      return function (cb) { record(path, arguments, 'event'); return subscribe(path, cb); };
    }
    if (kind === 'sync' || name === 'getStateSync') {
      return function () {
        record(path, arguments, 'sync');
        var storeKey = path.replace(/\.getStateSync$/, '');
        if (name === 'getStateSync') return stores[storeKey] !== undefined ? stores[storeKey] : {};
        var o = overrides[path];
        return o ? o.apply(null, arguments) : defaultFor(name);
      };
    }
    return function () {
      record(path, arguments, 'invoke');
      if (remote[path]) return rpc(path, safeArgs(arguments));
      var o = overrides[path];
      try {
        if (name === 'getState') {
          var sk = path.replace(/\.getState$/, '');
          return Promise.resolve(stores[sk] !== undefined ? stores[sk] : {});
        }
        return Promise.resolve(o ? o.apply(null, arguments) : defaultFor(name));
      } catch (e) { return Promise.reject(e); }
    };
  }
  function build(shape, path) {
    if (shape === 'fn' || shape === 'sync') return null;
    var out = {};
    Object.keys(shape).forEach(function (k) {
      var v = shape[k], p = path + '.' + k;
      if (v === 'fn' || v === 'sync') out[k] = makeMethod(p, k, v);
      else if (v && typeof v === 'object') out[k] = build(v, p);
      else out[k] = v === 'undefined' ? undefined : v;
    });
    return out;
  }
  // 这些全局在桌面版是普通数据对象，直接给值
  var plainGlobals = { process: true };
  Object.keys(manifest).forEach(function (g) {
    var v = plainGlobals[g] ? manifest[g] : build(manifest[g], g);
    try { Object.defineProperty(window, g, { value: Object.freeze(v), configurable: true, writable: false }); } catch (e) { window[g] = v; }
  });
  // 桌面功能开关（主进程通过 --desktop-features 传给 preload）
  window.desktopBootFeatures = D.bootFeatures || {};
  window.desktopHomePath = homePath;
  window.__shimReady = true;
  console.info('[shim] 桌面模拟层已装载，命名空间：', Object.keys(manifest).join(', '));
})();

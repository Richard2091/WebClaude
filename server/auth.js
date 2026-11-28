// 访问认证（只用 Node 标准库，Windows / macOS / Linux 通用）
//
// 配置（环境变量）：
//   WEBCLAUDE_PASSWORD      登录口令。未设置时自动生成访问令牌，保存在 data/access-token，
//                       启动时打印带令牌的登录链接（类似 Jupyter）。
//   WEBCLAUDE_NO_AUTH=1     关闭认证。只允许在监听本机回环地址时使用，并会校验 Host 头防 DNS 重绑定。
//   WEBCLAUDE_SECURE_COOKIE=1  Cookie 加 Secure（经 HTTPS 反向代理访问时开启；检测到 X-Forwarded-Proto: https 也会自动加）
//
// 机制：登录成功后下发 HttpOnly + SameSite=Strict 的签名 Cookie（30 天）；
// 所有页面、静态资源、接口、事件流都要求登录；写操作额外校验 Origin；登录失败按 IP 限速。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { DATA_DIR, writePrivate } = require('./data-dir');
const COOKIE = 'webclaude_session';
const MAX_AGE_S = 30 * 24 * 3600;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function readOrCreate(file, gen) {
  try { const v = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').trim(); if (v) return v; } catch {}
  const v = gen();
  writePrivate(file, v + '\n');
  return v;
}

function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }

const sha = (s) => crypto.createHash('sha256').update(s).digest();
function safeEqual(a, b) { return crypto.timingSafeEqual(sha(String(a)), sha(String(b))); }

function createAuth({ host, port, log }) {
  const noAuth = process.env.WEBCLAUDE_NO_AUTH === '1';
  const loopbackBind = LOOPBACK_HOSTS.has(host);
  if (noAuth && !loopbackBind) {
    throw new Error(`WEBCLAUDE_NO_AUTH=1 只能在监听本机（127.0.0.1 / localhost / ::1）时使用，当前监听 ${host}`);
  }
  const mode = process.env.WEBCLAUDE_PASSWORD ? 'password' : 'token';
  const secret = process.env.WEBCLAUDE_PASSWORD || readOrCreate('access-token', () => crypto.randomBytes(24).toString('base64url'));
  // 签名密钥与口令绑定：改口令或删除 data/cookie-key 都会让已登录的浏览器失效
  const key = sha('webclaude-cookie|' + readOrCreate('cookie-key', () => crypto.randomBytes(32).toString('hex')) + '|' + secret);

  // 登录限速：请求一到就先记一次尝试（防并发绕过），成功后清零；每个来源 15 分钟最多 10 次
  // 注意：经反向代理时所有人共用代理的地址，这里不读 X-Forwarded-For（无法确认代理可信）
  const attempts = new Map(); // 来源 -> [时间戳]
  function recent(k) {
    const now = Date.now();
    const arr = (attempts.get(k) || []).filter((t) => now - t < WINDOW_MS);
    if (arr.length) attempts.set(k, arr); else attempts.delete(k);
    return arr;
  }
  function tryAttempt(k) {
    const arr = recent(k);
    if (arr.length >= MAX_ATTEMPTS) return false;
    arr.push(Date.now());
    attempts.set(k, arr);
    return true;
  }
  setInterval(() => { for (const k of [...attempts.keys()]) recent(k); }, 60 * 1000).unref();

  function sign(exp, nonce) { return crypto.createHmac('sha256', key).update(exp + '.' + nonce).digest('base64url'); }
  function issue() {
    const exp = Math.floor(Date.now() / 1000) + MAX_AGE_S;
    const nonce = crypto.randomBytes(9).toString('base64url');
    return `${exp}.${nonce}.${sign(exp, nonce)}`;
  }
  function valid(v) {
    const [exp, nonce, mac] = String(v || '').split('.');
    if (!exp || !nonce || !mac || !/^\d+$/.test(exp)) return false;
    if (Number(exp) * 1000 < Date.now()) return false;
    return safeEqual(mac, sign(exp, nonce));
  }
  function cookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = safeDecode(part.slice(i + 1).trim());
    }
    return out;
  }
  const isHttps = (req) => process.env.WEBCLAUDE_SECURE_COOKIE === '1' || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  function setCookie(req, res, value, maxAge) {
    res.setHeader('set-cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`);
  }
  // 限速按来源地址归并：IPv4 按单个地址，IPv6 按 /64 网段（防轮换地址绕过）
  function ipOf(req) {
    let a = String(req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
    if (a.includes(':')) a = a.split(':').slice(0, 4).join(':') + '::/64';
    return a;
  }
  const hostName = (req) => String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();

  // 经反向代理访问时，浏览器的 Origin 是外部地址，而代理可能把 Host 改成 127.0.0.1:端口；
  // 用 WEBCLAUDE_PUBLIC_ORIGIN（逗号分隔，例如 https://code.example.com）声明允许的外部来源
  const publicOrigins = new Set((process.env.WEBCLAUDE_PUBLIC_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean));

  // 写操作的来源校验：有 Origin 时必须与 Host 一致（同源）或在 WEBCLAUDE_PUBLIC_ORIGIN 里；配合 SameSite=Strict 防 CSRF
  function originOk(req) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    const origin = req.headers.origin;
    if (!origin) return req.headers['sec-fetch-site'] ? req.headers['sec-fetch-site'] === 'same-origin' : true;
    if (publicOrigins.has(String(origin).toLowerCase())) return true;
    try { return new URL(origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase(); } catch { return false; }
  }

  function securityHeaders(res) {
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('x-content-type-options', 'nosniff');
  }

  // 登录后跳转只允许本站路径：按浏览器的规则解析（会去掉 Tab/换行、把 \ 当 /），解析后仍是本站才接受；
  // 返回值经 URL 序列化，只含 ASCII，可以安全放进响应头
  function safeNext(n) {
    try {
      const u = new URL(String(n || '/epitaxy'), 'http://webclaude.invalid');
      if (u.origin === 'http://webclaude.invalid' && u.pathname.startsWith('/') && !u.pathname.startsWith('//')) return u.pathname + u.search;
    } catch {}
    return '/epitaxy';
  }

  function loginPage(res, { next, error, status = 200 }) {
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const hint = mode === 'password' ? '请输入服务端设置的访问口令（WEBCLAUDE_PASSWORD）。' : '请输入访问令牌。令牌在服务端启动日志里，也保存在 data/access-token。';
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 · WebClaude</title><style>
:root{color-scheme:light dark;--bg:#faf9f5;--card:#fff;--fg:#1f1e1d;--sub:#73726c;--line:rgba(0,0,0,.12);--btn:#1f1e1d;--btnfg:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#1f1e1d;--card:#262624;--fg:#ececec;--sub:#a3a29d;--line:rgba(255,255,255,.12);--btn:#ececec;--btnfg:#1f1e1d}}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
form{width:min(360px,90vw);background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px}
h1{font-size:19px;margin:0 0 6px}p{color:var(--sub);font-size:13px;margin:0 0 18px}
input{box-sizing:border-box;width:100%;height:40px;border:1px solid var(--line);border-radius:10px;background:transparent;color:inherit;padding:0 12px;font:inherit}
button{margin-top:14px;width:100%;height:40px;border:0;border-radius:10px;background:var(--btn);color:var(--btnfg);font:inherit;cursor:pointer}
.err{color:#c4472f;font-size:13px;margin-top:10px}</style></head><body>
<form method="post" action="/__login"><h1>WebClaude</h1><p>${esc(hint)}</p>
<input type="hidden" name="next" value="${esc(next)}"><input type="password" name="password" placeholder="${mode === 'password' ? '访问口令' : '访问令牌'}" autofocus autocomplete="current-password">
<button type="submit">登录</button>${error ? `<div class="err">${esc(error)}</div>` : ''}</form></body></html>`);
  }

  function readForm(req, cb) {
    let buf = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { buf += c; if (buf.length > 8192) req.destroy(); });
    req.on('error', () => {});
    req.on('end', () => { try { cb(new URLSearchParams(buf)); } catch (e) { log && log('[认证] 处理登录出错', e.message); } });
  }

  // 返回 true 表示已放行；false 表示本函数已经写好响应
  function gate(req, res) {
    securityHeaders(res);
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); res.end(); return false; }
    const p = url.pathname;

    if (noAuth) {
      // 无认证模式只信任回环主机名，防止 DNS 重绑定让外部网页访问到本服务
      if (!LOOPBACK_HOSTS.has(hostName(req))) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Host 不被允许'); return false; }
      if (!originOk(req)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('来源校验失败'); return false; }
      return true;
    }

    if (p === '/__login') {
      if (req.method === 'POST') {
        if (!originOk(req)) { res.writeHead(403); res.end(); return false; }
        const ip = ipOf(req);
        if (!tryAttempt(ip)) { loginPage(res, { next: '/epitaxy', error: '尝试次数过多，请 15 分钟后再试。', status: 429 }); return false; }
        readForm(req, (form) => {
          const next = safeNext(form.get('next'));
          if (safeEqual(form.get('password') || '', secret)) {
            attempts.delete(ip);
            setCookie(req, res, issue(), MAX_AGE_S);
            log && log('[认证] 登录成功', ip);
            res.writeHead(303, { location: next });
            res.end();
          } else {
            log && log('[认证] 登录失败', ip);
            loginPage(res, { next, error: mode === 'password' ? '口令不正确。' : '令牌不正确。', status: 401 });
          }
        });
        return false;
      }
      loginPage(res, { next: safeNext(url.searchParams.get('next')) });
      return false;
    }
    if (p === '/__logout') {
      // 只接受本站发起的登出（防止别的同站页面把人登出）
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') { res.writeHead(403); res.end(); return false; }
      setCookie(req, res, '', 0);
      res.writeHead(303, { location: '/__login' });
      res.end();
      return false;
    }

    // 令牌模式下支持一次性带令牌的链接：校验后种 Cookie，并重定向去掉地址栏里的令牌
    if (mode === 'token' && req.method === 'GET' && url.searchParams.has('token')) {
      const ip = ipOf(req);
      if (tryAttempt(ip) && safeEqual(url.searchParams.get('token'), secret)) {
        attempts.delete(ip);
        url.searchParams.delete('token');
        setCookie(req, res, issue(), MAX_AGE_S);
        res.writeHead(303, { location: safeNext(url.pathname + url.search) });
        res.end();
        return false;
      }
    }

    if (valid(cookies(req)[COOKIE])) {
      if (!originOk(req)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('来源校验失败'); return false; }
      return true;
    }

    // 未登录：页面导航跳登录页，其余（接口、资源、事件流）返回 401
    const isPage = req.method === 'GET' && !path.extname(p) && !p.startsWith('/api/') && !p.startsWith('/__') && !p.startsWith('/edge-api/') &&
      String(req.headers.accept || '').includes('text/html');
    if (isPage) { res.writeHead(303, { location: '/__login?next=' + encodeURIComponent(safeNext(p + url.search)) }); res.end(); return false; }
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{"error":"未登录"}');
    return false;
  }

  function banner() {
    const shownHost = host === '0.0.0.0' || host === '::' ? '<本机IP>' : host.includes(':') ? `[${host}]` : host;
    const base = `http://${shownHost}:${port}`;
    if (noAuth) return `认证已关闭：${base}/epitaxy\n[警告] 本机上的任何账户和程序都能直接调用本服务执行命令；多人共用的机器上不要关闭认证。`;
    if (mode === 'password') return `已启用口令登录：${base}/epitaxy`;
    return `已启用令牌登录，打开这个链接即可登录：${base}/epitaxy?token=${secret}\n（令牌保存在 data/access-token，删除该文件并重启可更换）`;
  }

  return { gate, banner, mode, noAuth };
}

module.exports = { createAuth };

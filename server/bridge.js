// 浏览器 ↔ 服务端桥接（只用标准库）
// - POST /__bridge/rpc   {path, args}  -> {ok, value} | {ok:false, error}
// - GET  /__bridge/events  SSE，推送 {path, args}，由 shim 转给对应的 onXxx 订阅者
// 具体的桌面方法实现放在 handlers（见 local-sessions.js、fs-browse.js），这里只负责传输。
const clients = new Set();
const RPC_LIMIT = 32 << 20; // 32MB：消息里可能带粘贴的图片

function broadcast(path, ...args) {
  const data = `data: ${JSON.stringify({ path, args })}\n\n`;
  for (const res of clients) { try { res.write(data); } catch {} }
}

function handleEvents(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(': 已连接\n\n');
  clients.add(res);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

// 读请求体，超过上限返回 413；回调里出的错也兜住，不让它变成未捕获异常
function readBody(req, res, limit, cb) {
  let size = 0;
  const chunks = [];
  let aborted = false;
  req.on('data', (c) => {
    if (aborted) return;
    size += c.length;
    if (size > limit) {
      aborted = true;
      reply(res, 413, { ok: false, error: '请求体过大' });
      req.resume();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (aborted) return;
    try { cb(Buffer.concat(chunks).toString('utf8')); }
    catch (e) { if (!res.headersSent) reply(res, 500, { ok: false, error: '服务端出错' }); }
  });
  req.on('error', () => {});
}

function handleRpc(req, res, handlers, log) {
  readBody(req, res, RPC_LIMIT, async (buf) => {
    let msg;
    try { msg = JSON.parse(buf); } catch { return reply(res, 400, { ok: false, error: '请求不是合法 JSON' }); }
    const { path, args = [] } = msg || {};
    // 只认 handlers 自己的属性，避免取到原型链上的 constructor、toString 等
    if (typeof path !== 'string' || !Object.hasOwn(handlers, path) || typeof handlers[path] !== 'function') return reply(res, 404, { ok: false, error: `服务端未实现：${path}` });
    if (!Array.isArray(args)) return reply(res, 400, { ok: false, error: 'args 必须是数组' });
    try {
      const value = await handlers[path](...args);
      reply(res, 200, { ok: true, value: value === undefined ? null : value });
    } catch (e) {
      log && log('[RPC 出错]', path, e.message);
      reply(res, 200, { ok: false, error: e.message });
    }
  });
}

function reply(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

module.exports = { broadcast, handleEvents, handleRpc, readBody };

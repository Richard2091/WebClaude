// 从桌面版主进程的压缩代码中提取两张表，供服务端伪造 bootstrap 数据：
//   1. 第三方推理模式下的 GrowthBook 功能开关默认值表
//   2. 桌面功能支持表（前端据此决定显示哪些功能）
// 压缩后的变量名随版本变化，这里按"代码形状"在 .vite/build 下的所有文件里查找；找不到时报错并提示版本可能不兼容。
// 由 scripts/setup.js 调用。
const fs = require('fs');
const path = require('path');

function grabBraced(s, start) {
  let d = 0, k = s.indexOf('{', start);
  const b = k;
  for (; k < s.length; k++) { if (s[k] === '{') d++; else if (s[k] === '}' && --d === 0) break; }
  return s.slice(b, k + 1);
}

// 开关表形如 X={123456:{rule:"always",value:...},...}。主进程里有两张：
// 一张含大量 rule:"remote"（值从服务器取），另一张是第三方推理模式用的，只有 always / computed。取后者。
function findFlagTable(s) {
  let best = null;
  for (const m of s.matchAll(/([A-Za-z_$][\w$]*)=\{(\d{3,}):\{rule:"/g)) {
    const src = grabBraced(s, m.index + m[1].length + 1);
    const n = (src.match(/rule:"/g) || []).length;
    const remote = (src.match(/rule:"remote"/g) || []).length;
    if (remote > 0) continue;
    if (!best || n > best.n) best = { src, n };
  }
  return best && best.n > 20 ? best.src : null;
}

// 功能表是一个 return{...} 对象，里面有 chillingSlothEnterprise 等键；取包含该键且键最多的那个
function findFeatureTable(s) {
  let best = null;
  // 该键可能出现在多处（例如参数校验表），逐处往前找最近的 return{，取能把它包含进去、且键最多的那个对象
  for (const m of s.matchAll(/chillingSlothEnterprise:/g)) {
    const at = m.index;
    let from = at;
    for (let tries = 0; tries < 20; tries++) {
      const i = s.lastIndexOf('return{', from);
      if (i < 0 || at - i > 20000) break;
      const src = grabBraced(s, i + 6);
      if (i + 6 + src.length > at) {
        const n = (src.match(/(?:,|\{)[A-Za-z0-9_$]+:/g) || []).length;
        if (!best || n > best.n) best = { src, n };
        break;
      }
      from = i - 1;
    }
  }
  return best && best.n > 30 ? best.src : null;
}

function genMain(appDir) {
  const dir = path.join(appDir, '.vite', 'build');
  let flagSrc = null, featSrc = null;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const s = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!flagSrc && s.includes('rule:"always"')) flagSrc = findFlagTable(s);
    if (!featSrc && s.includes('chillingSlothEnterprise:')) featSrc = findFeatureTable(s);
    if (flagSrc && featSrc) break;
  }
  if (!flagSrc) throw new Error('没找到功能开关表，桌面版结构可能已变化');
  if (!featSrc) throw new Error('没找到桌面功能表，桌面版结构可能已变化');

  // 1. 功能开关：只取固定值（rule:"always"）；依赖运行时计算的两项给出合理默认值，其余为 null
  const table = Function('return ' + flagSrc)();
  const computed = {
    defaultModel: { model: 'claude-sonnet-5-5', overrideSticky: false, nuxId: null },
    coworkConfig: { enableAdditionalDirectoriesClaudeMd: true, autoDownloadInBackground: false, scheduledTaskMaxTurns: 10000, showScheduledTaskExactTimeOption: true },
  };
  const growthbook = {};
  for (const [k, r] of Object.entries(table)) {
    let v = null;
    if (r.rule === 'always') v = r.value; else if (r.rule === 'computed') v = computed[r.role] ?? null;
    growthbook[k] = { defaultValue: v ?? null };
  }

  // 2. 功能表：值为"直接支持"标记的视为 supported，其余（依赖条件判断的）一律按 unavailable 处理，
  //    Code 标签页需要的几项由服务端再强制打开
  const inner = featSrc.slice(1, -1);
  // "直接支持"的标记是表里作为裸值出现次数最多的那个标识符（不是函数调用）
  const supportedToken = (() => {
    const count = {};
    for (const m of inner.matchAll(/:([A-Za-z_$][\w$]*)(?=[,}])/g)) count[m[1]] = (count[m[1]] || 0) + 1;
    return Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  })();
  const features = {};
  for (const m of inner.matchAll(/(?:^|,)([A-Za-z0-9_$]+):/g)) {
    const key = m[1];
    if (features[key]) continue;
    const rest = inner.slice(m.index + m[0].length, m.index + m[0].length + 40);
    const tok = (rest.match(/^[A-Za-z_$][\w$]*/) || [''])[0];
    features[key] = supportedToken && tok === supportedToken && rest[tok.length] !== '(' ? { status: 'supported' } : { status: 'unavailable' };
  }
  for (const k of ['status', 'reason', 'unsupportedCode', 'e']) delete features[k];
  return { growthbook, features };
}

module.exports = { genMain };

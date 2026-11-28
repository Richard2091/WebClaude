// 从你自己的 Claude 桌面版安装包里提取 WebClaude 需要的文件，放到 vendor/（不随项目分发）：
//   vendor/ion/            桌面版自带的网页前端（来自 resources/ion-dist.asar）
//   vendor/gen/*.json      从桌面版里提取的接口清单、功能开关默认值、桌面功能表
//   vendor/version.json    桌面版版本号
//
// 用法：
//   npm run setup                         自动查找本机安装的 Claude 桌面版
//   npm run setup -- --from <resources目录>  指定包含 app.asar 和 ion-dist.asar 的目录
//                                          （Linux 没有官方桌面版：从 Windows 或 macOS 的安装目录里拷出这两个文件即可）
//   加 --keep-app 可保留解包后的主程序（vendor/app），便于排查问题
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractAsar } = require('./extract-asar');
const { genPreload } = require('./gen-preload');
const { genMain } = require('./gen-main');

const TESTED_VERSIONS = ['7.37095.0']; // 实测过的桌面版版本
const root = path.resolve(__dirname, '..');
const vendor = path.join(root, 'vendor');

function arg(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; }
const has = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const isResources = (d) => d && has(path.join(d, 'app.asar')) && has(path.join(d, 'ion-dist.asar'));

// 各平台官方安装位置
function candidates() {
  const out = [];
  const h = os.homedir();
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');
    const squirrel = path.join(local, 'AnthropicClaude');
    try {
      const apps = fs.readdirSync(squirrel).filter((d) => /^app-/.test(d)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const a of apps) out.push(path.join(squirrel, a, 'resources'));
    } catch {}
    out.push(path.join(local, 'Programs', 'Claude', 'resources'));
    if (process.env.ProgramFiles) out.push(path.join(process.env.ProgramFiles, 'Claude', 'resources'));
  } else if (process.platform === 'darwin') {
    out.push('/Applications/Claude.app/Contents/Resources', path.join(h, 'Applications', 'Claude.app', 'Contents', 'Resources'));
  } else {
    out.push('/usr/lib/claude-desktop/resources', '/opt/Claude/resources');
  }
  return out;
}

function main() {
  let from = arg('--from');
  if (from) {
    from = path.resolve(from);
    if (!isResources(from)) fail(`${from} 里没有 app.asar 和 ion-dist.asar`);
  } else {
    from = candidates().find(isResources);
    if (!from) fail('没有找到本机的 Claude 桌面版。请用 --from 指定包含 app.asar 和 ion-dist.asar 的目录。\n' +
      '  Windows：%LOCALAPPDATA%\\AnthropicClaude\\app-<版本>\\resources\n' +
      '  macOS：/Applications/Claude.app/Contents/Resources\n' +
      '  Linux：没有官方桌面版，从 Windows 或 macOS 的安装目录里拷出这两个文件');
  }
  console.log(`使用桌面版安装目录：${from}`);

  const ionDir = path.join(vendor, 'ion');
  const appDir = path.join(vendor, 'app');
  const genDir = path.join(vendor, 'gen');
  for (const d of [ionDir, appDir, genDir]) fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(genDir, { recursive: true });

  console.log('解包前端（ion-dist.asar）…');
  let r = extractAsar(path.join(from, 'ion-dist.asar'), ionDir);
  console.log(`  ${r.count} 个文件，${(r.bytes / 1e6).toFixed(1)} MB`);
  if (!has(path.join(ionDir, 'index.html'))) fail('ion-dist.asar 里没有 index.html，格式可能已变化');

  console.log('解包主程序（app.asar），用于提取接口清单…');
  r = extractAsar(path.join(from, 'app.asar'), appDir);
  console.log(`  ${r.count} 个文件，${(r.bytes / 1e6).toFixed(1)} MB`);

  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  const version = pkg.version || '0.0.0';
  console.log(`桌面版版本：${version}`);
  if (!TESTED_VERSIONS.includes(version)) console.warn(`[注意] WebClaude 只在 ${TESTED_VERSIONS.join('、')} 上实测过，这个版本可能需要适配。`);
  try {
    // 官方构建的 index.pre.js 开头就是打包后的代码；如果第一行是一段"注入"标记注释，说明安装包被第三方工具改过
    const pre = fs.readFileSync(path.join(appDir, '.vite', 'build', 'index.pre.js'), 'utf8').slice(0, 2000);
    if (/^\/\/.*INJECTED/i.test(pre.split('\n')[0])) console.warn('[注意] 这份安装包的主程序看起来被第三方工具改过，建议改用官方原版安装包。');
  } catch {}

  console.log('提取接口清单（preload）…');
  const origError = console.error;
  console.error = () => {}; // preload 在模拟环境里会打出一些无关的报错
  let manifest;
  try { manifest = genPreload(appDir); } finally { console.error = origError; }
  console.log(`  ${Object.keys(manifest).length} 个全局对象，claude.web 下 ${Object.keys(manifest['claude.web']).length} 个接口`);

  console.log('提取功能开关和桌面功能表…');
  const { growthbook, features } = genMain(appDir);
  console.log(`  功能开关 ${Object.keys(growthbook).length} 项，桌面功能 ${Object.keys(features).length} 项`);

  fs.writeFileSync(path.join(genDir, 'preload-manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(genDir, 'growthbook.json'), JSON.stringify(growthbook));
  fs.writeFileSync(path.join(genDir, 'boot-features.json'), JSON.stringify(features));
  fs.writeFileSync(path.join(vendor, 'version.json'), JSON.stringify({ version, extractedAt: new Date().toISOString() }, null, 1));

  if (!process.argv.includes('--keep-app')) fs.rmSync(appDir, { recursive: true, force: true });
  console.log('\n完成。启动：npm start');
}

function fail(msg) { console.error('失败：' + msg); process.exit(1); }

main();

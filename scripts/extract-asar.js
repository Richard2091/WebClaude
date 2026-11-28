// 只读解包 asar（不依赖第三方库）
// 用法：node scripts/extract-asar.js <asar 文件> <输出目录>；也可 require 后调用 extractAsar(src, outDir)
// 说明：标记为 unpacked 的文件从同名 .unpacked 目录复制
const fs = require('fs');
const path = require('path');

function extractAsar(src, outDir) {

const fd = fs.openSync(src, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerSize = head.readUInt32LE(4); // pickle 后的头部总长
const jsonLen = head.readUInt32LE(12);
const hbuf = Buffer.alloc(jsonLen);
fs.readSync(fd, hbuf, 0, jsonLen, 16);
const header = JSON.parse(hbuf.toString('utf8'));
const base = 8 + headerSize;

let count = 0;
let bytes = 0;
function walk(node, rel) {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const r = path.join(rel, name);
    const dest = path.join(outDir, r);
    if (entry.files) {
      fs.mkdirSync(dest, { recursive: true });
      walk(entry, r);
    } else if (entry.link) {
      // 符号链接：忽略
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (entry.unpacked) {
        const u = path.join(src + '.unpacked', r);
        if (fs.existsSync(u)) fs.copyFileSync(u, dest);
      } else {
        const size = entry.size || 0;
        const buf = Buffer.alloc(size);
        if (size) fs.readSync(fd, buf, 0, size, base + Number(entry.offset));
        fs.writeFileSync(dest, buf);
        bytes += size;
      }
      count++;
    }
  }
}
fs.mkdirSync(outDir, { recursive: true });
walk(header, '');
fs.closeSync(fd);
return { count, bytes };
}

module.exports = { extractAsar };

if (require.main === module) {
  const [, , src, outDir] = process.argv;
  if (!src || !outDir) { console.error('用法：node scripts/extract-asar.js <asar 文件> <输出目录>'); process.exit(1); }
  const { count, bytes } = extractAsar(src, outDir);
  console.log(`解包完成：${count} 个文件，${(bytes / 1e6).toFixed(1)} MB -> ${outDir}`);
}

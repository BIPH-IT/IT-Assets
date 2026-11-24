/* =============================================================================
 * 单文件预览构建器：把 public/ 下的 HTML + CSS + 3 个 JS 内联成一个自包含 HTML。
 * 输出：<项目根>/资产管理系统_单文件预览.html（可离线双击打开，无需服务端）。
 * 运行：node engineering/scripts/build-preview.js
 * ============================================================================= */
'use strict';
const fs = require('fs');
const path = require('path');

const PUB = path.resolve(__dirname, '../../public');
const OUT = path.resolve(__dirname, '../../../资产管理系统_单文件预览.html');
const read = f => fs.readFileSync(path.join(PUB, f), 'utf8');

let html = read('index.html');
const inlines = [
  ['<link rel="stylesheet" href="./style.css">', 'style', read('style.css')],
  ['<script src="./core.js"></script>', 'script', read('core.js')],
  ['<script src="./api.js"></script>', 'script', read('api.js')],
  ['<script src="./app.js"></script>', 'script', read('app.js')]
];
for (const [marker, tag, content] of inlines) {
  if (html.indexOf(marker) < 0) throw new Error('index.html 缺少标记：' + marker);
  // 防止脚本内容里出现 </script> 提前闭合（当前代码未出现，做防御性转义）
  const safe = tag === 'script' ? content.replace(/<\/script>/gi, '<\\/script>') : content;
  html = html.replace(marker, '<' + tag + '>\n' + safe + '\n</' + tag + '>');
}
html = html.replace('<title>资产管理系统 · RFID 资产台账与账实闭环</title>',
  '<title>资产管理系统 · RFID 资产台账与账实闭环 · v2.1（AD 域控实时同步 / 默认超级管理员）</title>\n' +
  '<!-- 自包含预览：由 engineering/scripts/build-preview.js 生成，请勿手工编辑 -->');
fs.writeFileSync(OUT, html, 'utf8');
console.log(JSON.stringify({ output: OUT, bytes: Buffer.byteLength(html, 'utf8'),
  inline: inlines.map(x => x[2].length), generatedAt: new Date().toISOString() }, null, 2));

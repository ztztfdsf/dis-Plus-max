/* 诊断一张实际下载的 CDN 图: 是不是喵图、哪种格式、为什么解不出来
 * 用法: node dev/diag-png.js <文件路径> [salt] */
'use strict';
const fs = require('fs');
const C = require('../src/core.js');
const pngDecode = require('../tests/png-decode.js');

const file = process.argv[2], salt = process.argv[3] || '';
const buf = fs.readFileSync(file);
const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
console.log('文件', file, buf.length, 'bytes');
console.log('isPng        :', C.isPng(u8));
// IHDR 尺寸
if (C.isPng(u8)) {
  const w = (u8[16] << 24 | u8[17] << 16 | u8[18] << 8 | u8[19]) >>> 0;
  const h = (u8[20] << 24 | u8[21] << 16 | u8[22] << 8 | u8[23]) >>> 0;
  console.log('IHDR         :', w + 'x' + h, 'bitDepth=' + u8[24], 'colorType=' + u8[25]);
  const F2 = 2 * (C.V3_FRAME || 12);
  console.log('去框后       :', (w - F2) + 'x' + (h - F2), '(框宽 ' + F2 + ')');
  for (let T = 64; T <= C.V3_CAP_TILE; T *= 2) {
    if ((w - F2) % T === 0 && (h - F2) % T === 0) console.log('  整除 tile   :', T, 'px → 网格', (w - F2) / T + 'x' + (h - F2) / T);
  }
  // 列前 4 个 chunk
  let off = 8, chunks = [];
  while (off + 8 <= u8.length && chunks.length < 6) {
    const len = (u8[off] << 24 | u8[off + 1] << 16 | u8[off + 2] << 8 | u8[off + 3]) >>> 0;
    let t = ''; for (let i = 0; i < 4; i++) t += String.fromCharCode(u8[off + 4 + i]);
    chunks.push(t + '(' + len + ')');
    if (t === 'IEND') break;
    off += 12 + len;
  }
  console.log('chunks       :', chunks.join(' '));
}
const mk = C.pngReadMarker(u8, salt);
console.log('pngReadMarker:', mk ? JSON.stringify(mk) : 'null (前 128 字节里没有 moEg 标记块)');

const img = pngDecode(buf);
console.log('解码像素     :', img.width + 'x' + img.height);
const meta = C.readMetaV3(img.data, img.width, img.height, salt);
console.log('readMetaV3   :', meta ? JSON.stringify(meta) : 'null');
const magic = C.probeMagic(img.data, img.width, img.height);
console.log('probeMagic   :', magic, '(末行标记像素是否存在)');
if (meta) {
  const d = C.decodeImage(img, { salt });
  console.log('decodeImage  :', d.ok ? ('ok ' + d.width + 'x' + d.height) : ('fail ' + d.reason));
} else {
  const df = C.detectFrame(img);
  console.log('detectFrame  :', JSON.stringify(df), '(定位框识别 → 判断是否被重压)');
}

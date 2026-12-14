/* 缩略图预览解码验证 (离线, Node)。用法: node dev/preview-check.js
 * 做法: 造一张有结构的图 → v3 编码 → 模拟 Discord 缩略图(盒式降采样到 ~500px)
 *      → 只用缩略图解出预览 → 与原图降采样版逐像素比。 */
'use strict';
const C = require('../src/core.js');

function makeImage(w, h) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    // 结构: 大色块 + 渐变 + 一个圆 + 一条斜线 (能一眼看出构型有没有还原)
    let r = 30 + 180 * (x / w), g = 40 + 150 * (y / h), b = 60 + 120 * ((x + y) / (w + h));
    if (((x / w) * 4 | 0) % 2 === 0) { r = Math.min(255, r + 40); b = Math.max(0, b - 30); }
    const dx = x - w * 0.3, dy = y - h * 0.65;
    if (dx * dx + dy * dy < (w * 0.12) ** 2) { r = 250; g = 240; b = 235; }
    if (Math.abs((y - x * 0.5) - h * 0.2) < h * 0.02) { r = 20; g = 20; b = 20; }
    d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255;
  }
  return { width: w, height: h, data: d };
}
function boxDown(im, tw) {
  const s = im.width / tw, ow = tw, oh = Math.max(1, Math.round(im.height / s));
  const out = new Uint8ClampedArray(ow * oh * 4);
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    const x0 = Math.floor(x * s), x1 = Math.min(im.width, Math.max(x0 + 1, Math.floor((x + 1) * s)));
    const y0 = Math.floor(y * s), y1 = Math.min(im.height, Math.max(y0 + 1, Math.floor((y + 1) * s)));
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
      const i = (yy * im.width + xx) * 4;
      r += im.data[i]; g += im.data[i + 1]; b += im.data[i + 2]; a += im.data[i + 3]; n++;
    }
    const o = (y * ow + x) * 4;
    out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
  }
  return { width: ow, height: oh, data: out };
}
function err(a, b) {           // 平均绝对误差 (0..255), 不是 PSNR 更直观
  let s = 0, n = 0;
  const m = Math.min(a.data.length, b.data.length);
  for (let i = 0; i < m; i++) { if (i % 4 === 3) continue; s += Math.abs(a.data[i] - b.data[i]); n++; }
  return s / n;
}
function corr(a, b) {          // 亮度相关系数
  const n = Math.min(a.data.length, b.data.length) / 4 | 0;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    const x = a.data[i] * 0.299 + a.data[i + 1] * 0.587 + a.data[i + 2] * 0.114;
    const y = b.data[i] * 0.299 + b.data[i + 1] * 0.587 + b.data[i + 2] * 0.114;
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
  }
  return (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
}

/* 模拟 webp 有损: 4:2:0 色度抽样 + 高斯噪声 σ (``quality=lossy`` 的粗糙替身) */
function webpIsh(im, sigma) {
  const { width: w, height: h, data: d } = im;
  const out = new Uint8ClampedArray(d.length);
  out.set(d);
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
    let cb = 0, cr = 0, n = 0;
    for (let yy = y; yy < Math.min(h, y + 2); yy++) for (let xx = x; xx < Math.min(w, x + 2); xx++) {
      const i = (yy * w + xx) * 4;
      cb += -0.168736 * d[i] - 0.331264 * d[i + 1] + 0.5 * d[i + 2];
      cr += 0.5 * d[i] - 0.418688 * d[i + 1] - 0.081312 * d[i + 2];
      n++;
    }
    cb /= n; cr /= n;
    for (let yy = y; yy < Math.min(h, y + 2); yy++) for (let xx = x; xx < Math.min(w, x + 2); xx++) {
      const i = (yy * w + xx) * 4;
      const Y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      out[i] = Y + 1.402 * cr; out[i + 1] = Y - 0.344136 * cb - 0.714136 * cr; out[i + 2] = Y + 1.772 * cb;
    }
  }
  if (sigma > 0) { let s = 7; for (let i = 0; i < out.length; i++) { if (i % 4 === 3) continue; s = (s * 1103515245 + 12345) & 0x7fffffff; out[i] += ((s >>> 16) / 65535 - 0.5) * 2 * sigma; } }
  return { width: w, height: h, data: out };
}

console.log('尺寸 | 缩略图 | 未解码(乱码) | 预览解码 | 相关系数 乱码→预览');
for (const [w, h, tw] of [[1024, 768, 500], [1024, 1536, 550], [2048, 1536, 498]]) {
  const orig = makeImage(w, h);
  const enc = C.encodeImage(orig, {});
  const thumbEnc = boxDown({ width: enc.width, height: enc.height, data: enc.data }, tw);
  const thumbOrig = boxDown(orig, thumbEnc.width);
  for (const sigma of [0, 4]) {
    const thumbIn = webpIsh(thumbEnc, sigma);
    const r = C.decodePreview(thumbIn, { w, h, salt: '' });
    if (!r.ok) { console.log(w + 'x' + h, '预览失败:', r.reason, r.err); continue; }
    const pr = { width: r.width, height: r.height, data: r.data };
    const truth = boxDown(orig, r.width);
    const eRaw = err(thumbIn, truth), eDec = err(pr, truth);
    console.log(`${w}x${h} | ${tw}px σ${sigma} | MAE ${eRaw.toFixed(1)} corr ${corr(thumbIn, truth).toFixed(3)} | MAE ${eDec.toFixed(1)} corr ${corr(pr, truth).toFixed(3)} | ${r.tile}px tile, 输出 ${r.width}x${r.height}`);
  }
}

// 将 975x660 的面板 PNG 等比放大到 >=1280x800（×1.33 最近邻插值，纯 Node 无依赖）。
// 输入：docs/panel.png（RGBA 或 RGB 真彩色 PNG）
// 输出：docs/panel.png（覆盖，1287x880）
'use strict';
const fs = require('fs');
const zlib = require('zlib');

const SRC = process.argv[2] || 'docs/panel.png';
const DST = process.argv[3] || 'docs/panel.png';
const MINW = 1280, MINH = 800;

const buf = fs.readFileSync(SRC);
if (buf.readUInt32BE(0) !== 0x89504E47) throw new Error('not a PNG');

// ---- 解析 IHDR ----
const W = buf.readUInt32BE(16), H = buf.readUInt32BE(20);
const bitDepth = buf[24], colorType = buf[25], interlace = buf[28];
if (bitDepth !== 8) throw new Error('unsupported bitDepth ' + bitDepth);
if (interlace !== 0) throw new Error('interlaced PNG not supported');
const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
if (!channels) throw new Error('unsupported colorType ' + colorType);

// ---- 拼接所有 IDAT，解压出原始像素流（带 filter 字节）----
let pos = 8, idat = [];
while (pos < buf.length) {
  const len = buf.readUInt32BE(pos), type = buf.toString('ascii', pos + 4, pos + 8);
  if (type === 'IDAT') idat.push(buf.slice(pos + 8, pos + 8 + len));
  pos += 12 + len;
}
const raw = zlib.inflateSync(Buffer.concat(idat));
const stride = 1 + W * channels; // 每行 filter 字节 + 像素

// ---- unfilter（PNG 标准五种 filter）----
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
}
const pixels = Buffer.alloc(W * H * channels);
for (let y = 0; y < H; y++) {
  const f = raw[y * stride];
  const rowStart = y * stride + 1, prevStart = (y - 1) * stride + 1;
  for (let x = 0; x < W * channels; x++) {
    const left = x >= channels ? pixels[y * W * channels + x - channels] : 0;
    const up = y > 0 ? pixels[(y - 1) * W * channels + x] : 0;
    const ul = y > 0 && x >= channels ? pixels[(y - 1) * W * channels + x - channels] : 0;
    let v = raw[rowStart + x];
    if (f === 1) v = (v + left) & 255;
    else if (f === 2) v = (v + up) & 255;
    else if (f === 3) v = (v + ((left + up) >> 1)) & 255;
    else if (f === 4) v = (v + paeth(left, up, ul)) & 255;
    pixels[y * W * channels + x] = v;
  }
}

// ---- 最近邻放大 ----
const scale = Math.max(MINW / W, MINH / H);
const NW = Math.round(W * scale), NH = Math.round(H * scale);
const out = Buffer.alloc(NW * NH * channels);
for (let y = 0; y < NH; y++) {
  const sy = Math.min(Math.floor(y / scale), H - 1);
  for (let x = 0; x < NW; x++) {
    const sx = Math.min(Math.floor(x / scale), W - 1);
    const di = (y * NW + x) * channels, si = (sy * W + sx) * channels;
    for (let c = 0; c < channels; c++) out[di + c] = pixels[si + c];
  }
}

// ---- 编码：filter 0（None）逐行 + zlib ----
const strideOut = 1 + NW * channels;
const rawOut = Buffer.alloc(strideOut * NH);
for (let y = 0; y < NH; y++) {
  rawOut[y * strideOut] = 0;
  out.copy(rawOut, y * strideOut + 1, y * NW * channels, (y + 1) * NW * channels);
}
const compressed = zlib.deflateSync(rawOut, { level: 9 });

// ---- 写 PNG（colorType 保持原样，无 tRNS/palette 特殊处理）----
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = crc32(Buffer.concat([t, data]));
  return Buffer.concat([len, t, data, crc]);
}
let CRC_T = new Int32Array(256);
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); CRC_T[n] = c; }
function crc32(b) {
  let c = -1;
  for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8);
  const out = Buffer.alloc(4); out.writeInt32BE(c ^ -1, 0); return out;
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(NW, 0); ihdr.writeUInt32BE(NH, 4);
ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  chunk('IHDR', ihdr), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0)),
]);
fs.writeFileSync(DST, png);
console.log(`OK: ${W}x${H} -> ${NW}x${NH} (scale ${scale.toFixed(3)}), ${png.length} bytes -> ${DST}`);

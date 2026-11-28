/* og-cache「要不要縮」的離線測試（2026-11-16）：dims.js 的檔頭解析與判斷都是純函式，node 直接跑。
     node tests/og-downscale.test.js          → 合成檔頭的單元測試
     node tests/og-downscale.test.js --scan   → 另外唯讀掃一遍 og-cache/，印出新舊規則各縮幾張
   ⚠️ --scan 只讀不寫，不會動 og-cache 裡的任何檔案。 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { imageSizeFromBytes, exceedsImageBudget } = require(path.join(__dirname, '..', 'src', 'dims.js'));

const KB = 1024;
const MAX_BYTES = 300 * KB;
const MAX_EDGE = 640 * 2;   // ＝ gallery.js 的 OG_MAX_EDGE（thumbs.js THUMB_MAX × 2）

const u8 = (arr, pad = 64) => { const b = new Uint8Array(Math.max(arr.length, pad)); b.set(arr); return b; };
const str = (s) => Array.from(s, (c) => c.charCodeAt(0));
const be16 = (n) => [(n >> 8) & 255, n & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const le16 = (n) => [n & 255, (n >> 8) & 255];
const le24 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];

// ── 合成檔頭 ──
const png = (w, h) => u8([0x89, ...str('PNG\r\n\x1a\n'), ...be32(13), ...str('IHDR'), ...be32(w), ...be32(h), 8, 6, 0, 0, 0]);
const gif = (w, h) => u8([...str('GIF89a'), ...le16(w), ...le16(h)]);
const riff = (fourcc, body) => u8([...str('RIFF'), 0, 0, 0, 0, ...str('WEBP'), ...str(fourcc), 0, 0, 0, 0, ...body]);
const vp8 = (w, h) => riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)]);
const vp8l = (w, h) => {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  return riff('VP8L', [0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255]);
};
const vp8x = (w, h) => riff('VP8X', [0x10, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]);
// JPEG：SOI → APP0（JFIF）→ DQT → SOFn
const jpeg = (w, h, sof = 0xc0) => u8([
  0xff, 0xd8,
  0xff, 0xe0, ...be16(16), ...str('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0,
  0xff, 0xdb, ...be16(4), 0, 0,
  0xff, sof, ...be16(17), 8, ...be16(h), ...be16(w), 3,
], 128);

const eq = (b, w, h, type) => assert.deepStrictEqual(imageSizeFromBytes(b), { w, h, type });
eq(png(2536, 1288), 2536, 1288, 'png');
eq(gif(777, 1555), 777, 1555, 'gif');
eq(vp8(1237, 569), 1237, 569, 'webp');
eq(vp8l(1237, 569), 1237, 569, 'webp');
eq(vp8l(16384, 1), 16384, 1, 'webp');          // 14-bit 欄位的兩端
eq(vp8x(333, 4001), 333, 4001, 'webp');
eq(jpeg(2536, 1288), 2536, 1288, 'jpeg');
eq(jpeg(1080, 4000, 0xc2), 1080, 4000, 'jpeg'); // progressive
// ArrayBuffer（requestUrl 給的就是這個）與 node Buffer 都要吃
eq(jpeg(10, 20).buffer, 10, 20, 'jpeg');
eq(Buffer.from(png(5, 6)), 5, 6, 'png');

// 解析不出來 → null（呼叫端只看檔案大小）
const nul = (b, why) => assert.strictEqual(imageSizeFromBytes(b), null, why);
nul(u8(str('<!DOCTYPE html><html>')), 'HTML 錯誤頁');
nul(u8([0, 0, 0, 0x1c, ...str('ftypavif')]), 'AVIF 不支援');
nul(u8([0xff, 0xd8, 0xff, 0xda, 0, 8]), 'JPEG：SOF 之前就開始掃描');
nul(u8([0xff, 0xd8, 0xff, 0xe0, 0, 16]), 'JPEG：檔頭截斷');
nul(jpeg(0, 100), '寬為 0');
nul(png(100, 0), '高為 0');
nul(new Uint8Array(10), '太短');
nul(null, 'null');
nul('abc', '不是位元組');
// 不論在哪裡截斷都不能丟例外
for (const b of [png(9, 9), gif(9, 9), vp8(9, 9), vp8l(9, 9), vp8x(9, 9), jpeg(9, 9)]) {
  for (let n = 0; n <= b.length; n++) imageSizeFromBytes(b.subarray(0, n));
}
for (let k = 0; k < 2000; k++) {
  const b = new Uint8Array(32 + (k % 200));
  for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0;
  if (k % 4 === 0) { b[0] = 0xff; b[1] = 0xd8; }
  imageSizeFromBytes(b);
}

// ── 判斷規則 ──
const need = (bytes, size) => exceedsImageBudget(bytes, size, MAX_BYTES, MAX_EDGE);
assert.strictEqual(need(247 * KB, { w: 2536, h: 1288 }), true, '壓得好的大圖（實例）');
assert.strictEqual(need(100 * KB, { w: 1200, h: 630 }), false, '標準 og 尺寸不動');
assert.strictEqual(need(100 * KB, { w: 1280, h: 1280 }), false, '剛好等於門檻不縮');
assert.strictEqual(need(100 * KB, { w: 1080, h: 4000 }), true, '直式長圖看長邊');
assert.strictEqual(need(301 * KB, { w: 600, h: 600 }), true, '超過 300KB 照舊');
assert.strictEqual(need(247 * KB, null), false, '尺寸不明 → 只看大小（舊規則）');
assert.strictEqual(need(301 * KB, null), true, '尺寸不明但超過 300KB');

console.log('og-downscale：全部通過');

// ── 選用：唯讀掃描 og-cache ──
if (process.argv.includes('--scan')) {
  const dir = path.join(__dirname, '..', 'og-cache');
  const rows = [];
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.json')) continue;
    const buf = fs.readFileSync(dir + '/' + f);
    rows.push({ f, size: buf.length, d: imageSizeFromBytes(buf) });
  }
  const oldR = (r) => r.size > MAX_BYTES;
  const newR = (r) => need(r.size, r.d);
  const fmt = (r) => `${r.f} ${r.d ? r.d.w + '×' + r.d.h : '尺寸不明'} ${Math.round(r.size / KB)}KB`;
  console.log(`og-cache：${rows.length} 檔，解析不出尺寸 ${rows.filter((r) => !r.d).length} 檔`);
  console.log(`舊規則會縮 ${rows.filter(oldR).length} 張；新規則會縮 ${rows.filter(newR).length} 張`);
  const gained = rows.filter((r) => newR(r) && !oldR(r));
  console.log(`舊規則漏掉、新規則補上 ${gained.length} 張：\n  ` + gained.map(fmt).join('\n  '));
  const stillTall = rows.filter((r) => r.d && Math.max(r.d.w, r.d.h) > MAX_EDGE && !newR(r));
  console.log(`新規則仍漏掉（長邊超標卻不縮）${stillTall.length} 張`);
  console.log('尺寸不明的檔：\n  ' + rows.filter((r) => !r.d).map(fmt).join('\n  '));
}

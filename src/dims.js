'use strict';

/* ===== 長寬比預取（2026-08-04）=====
 *
 * 為什麼需要這支：
 *   卡片高度＝欄寬 × 長寬比（overlay 版型實測固定開銷只有 0.4px，見診斷指令），
 *   所以只要知道每張圖的長寬比，整個資料夾的總高度就能**在畫之前算準**，
 *   捲軸從第一幀就正確、之後完全不動。
 *
 *   但長寬比原本只在「卡片真的被掛上去、圖片真的載入完成」時才記錄。
 *   虛擬化一次只掛十幾張，於是 305 張的資料夾捲半天命中率也才 3% ——
 *   總高度永遠在收斂，捲軸就永遠在跳。
 *
 * 做法：開啟資料夾時，在背景把「還沒有長寬比」的項目補齊。
 *
 * ⚠️ 為什麼用脫離 DOM 的 Image 而不是自己解檔頭：
 *    看似「讀檔頭解析寬高」最省，但 Obsidian 的 adapter 沒有範圍讀取，
 *    readBinary 一律整檔讀進來 —— 305 張就是幾百 MB 的 I/O，反而更貴。
 *    脫離 DOM 且從未繪製的 <img>，瀏覽器不會配置完整點陣圖，
 *    naturalWidth/Height 拿完就把 src 清掉即可。
 *
 * ⚠️ 併發一定要壓住。這裡每一張都是真的在解圖，一次放太多就會重演
 *    「一次解碼幾十張原圖」的記憶體問題（thumbs.js 開頭那個坑）。
 */

const CONCURRENCY_DESKTOP = 4;
const CONCURRENCY_MOBILE = 2;
const BATCH_NOTIFY = 40;   // 每補齊這麼多筆就回報一次，讓版面漸進收斂而不是等到最後

class DimPrefetcher {
  constructor(plugin) {
    this.plugin = plugin;
    this.queue = [];
    this.busy = 0;
    this.token = 0;        // 換資料夾就 +1，舊的回呼一律作廢
    this.done = 0;
    this.onBatch = null;
  }

  /* items：[{ file, src }]；onBatch：補齊一批後的回呼（通常拿去重算版面） */
  start(items, onBatch) {
    this.cancel();
    const idx = this.plugin._dimIndex || (this.plugin._dimIndex = {});
    const ogIdx = this.plugin._ogIndex || {};
    const adapter = this.plugin.app.vault.adapter;
    const want = [];
    for (const it of items || []) {
      if (!it || !it.file) continue;
      const key = it.file.path;
      /* ⚠️ 順序有意義：先擋掉「已經知道長寬比」的，再讀 it.src。
         it.src 是惰性 getter（md 封面要解 frontmatter/內文），
         先讀的話等於把整個資料夾的封面全部強制求值一次。 */
      if (idx[key]) continue;
      if (!it.src) {
        /* 沒有封面，但這則筆記的 og:image **已經下載在 og-cache 裡**（只是還沒人捲到
           它、所以長寬比沒被記錄過）→ 一併補齊。
           不補的話這類卡片會一直用文字卡的 180px 佔位，圖進來才撐開，
           每次捲到就讓下方整批卡片跳位（IG 筆記夾整夾都是這型）。
           PDF 不在這裡處理：它的縮圖是 runtime 才渲染的，沒有現成檔案可量，
           改由 loadPdfThumb 渲染完順手記錄。 */
        const ogKey = 'og:' + key;
        const rec = ogIdx[key];
        if (!idx[ogKey] && rec && rec.file) {
          want.push({ key: ogKey, src: adapter.getResourcePath(this.plugin.ogCacheDir() + '/' + rec.file) });
        }
        continue;
      }
      want.push({ key, src: it.src });
    }
    if (!want.length) return 0;

    // ⚠️ 先把數量存下來再開跑：this.queue 就是 want 這個陣列本身，
    //    _pump() 會 shift 掉元素，跑完之後 want.length 已經不是原本的量了。
    const total = want.length;
    this.queue = want;
    this.onBatch = onBatch || null;
    this.done = 0;
    const n = document.body.classList.contains('is-mobile') ? CONCURRENCY_MOBILE : CONCURRENCY_DESKTOP;
    for (let i = 0; i < n; i++) this._pump();
    return total;
  }

  cancel() {
    this.token++;
    this.queue = [];
    this.onBatch = null;
    /* busy 歸零＝「舊的 in-flight 不再計入併發」。
       配合 finish() 裡「token 不符就不動 busy」，才不會等舊工作回來把 busy 減成負數
       （負數會讓實際併發變成 CONCURRENCY + |負值|，破壞壓記憶體的前提）。 */
    this.busy = 0;
  }

  _pump() {
    if (!this.queue.length) {
      // 全部跑完 → 最後回報一次，讓版面用完整資訊重算
      if (this.busy === 0 && this.onBatch) { const cb = this.onBatch; this.onBatch = null; cb(true); }
      return;
    }
    const my = this.token;
    const job = this.queue.shift();
    this.busy++;

    const img = new Image();
    let settled = false;
    const finish = (w, h) => {
      if (settled) return;
      settled = true;
      img.onload = img.onerror = null;
      img.src = '';                            // 立刻放掉，不等 GC
      // 已經換資料夾了：這筆結果作廢，且 busy 已被 cancel() 歸零 → 不能再減（會變負數）
      if (my !== this.token) return;
      this.busy--;
      if (w > 0 && h > 0) {
        (this.plugin._dimIndex || (this.plugin._dimIndex = {}))[job.key] = [w, h];
        this.plugin.saveDimIndex();
        this.done++;
        if (this.done % BATCH_NOTIFY === 0 && this.onBatch) this.onBatch(false);
      }
      this._pump();
    };

    img.onload = () => finish(img.naturalWidth, img.naturalHeight);
    // 失敗也要往下走，否則整條佇列會卡住（壞檔、權限、路徑失效都可能）
    img.onerror = () => finish(0, 0);
    img.decoding = 'async';
    img.src = job.src;
  }
}

/* ===== 從檔頭讀像素尺寸（2026-11-16）=====
 *
 * 給「位元組已經整份在記憶體裡」的場合用（og-cache 下載完、落地前）。
 * 上面 DimPrefetcher 不解檔頭的理由是「adapter 沒有範圍讀取、整檔讀進來太貴」，
 * 這裡位元組已經在手上，讀幾十個位元組就知道寬高，不必為此多解碼一次點陣圖。
 *
 * 支援 JPEG（含 progressive）、PNG、GIF、WebP（VP8／VP8L／VP8X）。
 * 其餘格式（AVIF、BMP、SVG、HTML 錯誤頁……）或檔頭殘缺 → 回 null，
 * 呼叫端要把 null 當成「不知道尺寸」，退回只看檔案大小的舊規則。
 * 純函式、不碰 DOM，node 可以直接測（tests/og-downscale.test.js）。
 *
 * 回傳 { w, h, type }；w、h 是檔頭記載的像素數，不含 EXIF 旋轉
 * （旋轉只會對調寬高，長邊不變；需要真實方向的場合請另外處理）。 */
function imageSizeFromBytes(input) {
  try {
    const b = input instanceof Uint8Array ? input
      : input instanceof ArrayBuffer ? new Uint8Array(input)
      : (input && input.buffer instanceof ArrayBuffer) ? new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength)
      : null;
    if (!b || b.length < 24) return null;
    const be16 = (i) => (b[i] << 8) | b[i + 1];
    const le16 = (i) => b[i] | (b[i + 1] << 8);
    const be32 = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
    const le24 = (i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
    const ascii = (i, n) => String.fromCharCode.apply(null, b.subarray(i, i + n));
    const ok = (w, h, type) => (w > 0 && h > 0 ? { w, h, type } : null);

    // PNG：簽章 8 bytes，第一個 chunk 必須是 IHDR（寬高各 4 bytes、big-endian）
    if (b[0] === 0x89 && ascii(1, 3) === 'PNG') {
      if (ascii(12, 4) !== 'IHDR') return null;   // Apple 的 CgBI 變體等：不猜
      return ok(be32(16), be32(20), 'png');
    }
    // GIF：邏輯畫面寬高（little-endian）
    if (ascii(0, 4) === 'GIF8') return ok(le16(6), le16(8), 'gif');
    // WebP：RIFF....WEBP + 第一個 chunk
    if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
      const fourcc = ascii(12, 4);
      if (fourcc === 'VP8 ') {
        // 有損：frame tag 3 bytes 後接起始碼 9D 01 2A，再來是 14-bit 寬高（高 2 bit 是縮放旗標）
        if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
        return ok(le16(26) & 0x3fff, le16(28) & 0x3fff, 'webp');
      }
      if (fourcc === 'VP8L') {
        // 無損：簽章 0x2F 後 14-bit (寬-1)、14-bit (高-1)，位元緊密排列
        if (b[20] !== 0x2f) return null;
        const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
        return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1, 'webp');
      }
      if (fourcc === 'VP8X') {
        // 延伸格式（動畫、透明、EXIF）：24-bit (畫布寬-1)、(畫布高-1)
        if (b.length < 30) return null;
        return ok(le24(24) + 1, le24(27) + 1, 'webp');
      }
      return null;
    }
    // JPEG：逐段跳 marker，找第一個 SOFn（baseline C0、progressive C2……）
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null;              // 段落沒對齊 → 檔案壞了，不猜
        const m = b[i + 1];
        if (m === 0xff) { i++; continue; }           // 填充用的 0xFF
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }   // 沒有長度欄位的 marker
        if (m === 0xd9 || m === 0xda) return null;   // 影像結束／開始掃描了還沒看到 SOF
        const len = be16(i + 2);
        if (len < 2) return null;
        // SOF0–SOF15，排除 C4（DHT）、C8（JPG 保留）、CC（DAC）
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return ok(be16(i + 7), be16(i + 5), 'jpeg');
        }
        i += 2 + len;
      }
      return null;
    }
    return null;
  } catch (e) { return null; }
}

/* 「要不要縮」的判斷（2026-11-16，og-cache 用）：檔案超過 maxBytes，或長邊超過 maxEdge。
   size 是 imageSizeFromBytes 的結果；null（不知道尺寸）時只看檔案大小 —— 就是改版前的規則，
   解析失敗最多退回舊行為，不會因此多縮或少縮。 */
function exceedsImageBudget(byteLength, size, maxBytes, maxEdge) {
  if (byteLength > maxBytes) return true;
  return !!(size && Math.max(size.w, size.h) > maxEdge);
}

module.exports = { DimPrefetcher, imageSizeFromBytes, exceedsImageBudget };

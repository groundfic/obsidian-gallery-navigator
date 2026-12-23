'use strict';

/*
 * Gallery Navigator
 * 以封面卡片視覺化瀏覽整個 vault。集合總覽(資料夾) → 進資料夾 → 筆記卡片牆。
 * 核心封面/標籤邏輯移植自 vault 內的 BASE/Code/Collections code.md (js-engine)。
 */

const { Plugin, ItemView, MarkdownView, TFolder, TFile, Menu, FuzzySuggestModal, SuggestModal, Notice, setIcon, addIcon, getIconIds, Modal, requestUrl, PluginSettingTab, Setting, loadPdfJs, normalizePath } = require('obsidian');
const { t, setLang, isZh } = require('./i18n.js');
const { ThumbCache, THUMB_MAX, THUMB_DROPPED, hash64 } = require('./thumbs.js');
const { DimPrefetcher, imageSizeFromBytes, exceedsImageBudget } = require('./dims.js');
const { setupCanvasImageToNote } = require('./canvasnote.js');
const { VirtualWall } = require('./virtual.js');
const { downscaleBytes, withTimeout } = require('./linkcard.js');   // og-cache 的縮圖與逾時沿用同一支
const { splitState, mergeShared, deepEqual, isPlainObject, clone: cloneState } = require('./statesync.js');
const { startReorderDrag } = require('./treereorder.js');
// 全文搜尋拆到 search.js（2026-11-24）；它需要的 coverSrc 等由下方 initSearch() 注入，見「Plugin」段開頭
const { init: initSearch, gnSnippet, gnHighlightTerms, gnHighlightInto, GnSearchModal, GnSearchIndex } = require('./search.js');
// 對話框（交換圖片、資料夾選擇器、確認刪除、文字輸入、圖示選擇器）拆到 modals.js（2026-11-29）；
// 它需要的 IMG_EXT 等由下方 initModals() 注入，見「View」段開頭
const { init: initModals, SwapImageModal, FolderSuggest, ConfirmModal, InputModal, IconPickerModal } = require('./modals.js');
// 瀑布流版面引擎拆到 masonry.js（2026-11-29）；它不依賴這支的任何東西，所以不需要 init 注入
const { MasonryLayout } = require('./masonry.js');
// 設定頁拆到 settings.js（2026-11-29）；它只用 obsidian、i18n 與建構子傳進來的 plugin，不需要 init 注入
const { GallerySettingTab } = require('./settings.js');

// 這台裝置的檢視狀態存在 Obsidian 的本機儲存空間時用的 key（見 statesync.js）
const LOCAL_STATE_KEY = 'gallery-navigator-view-state';

/* og-cache 治理（2026-08-12；縮圖規則 2026-11-16 修訂）：
   • 網路失敗的負記錄有效期 15 分鐘（「確定沒有 og:image」則是永久，兩者分開記）
   • 下載的圖「超過 300KB，或長邊超過 OG_MAX_EDGE（1280px）」就縮再落地：
     寬 ≤ 640、高 ≤ 1280，輸出 JPEG。卡片最寬約 300px，存原圖純屬浪費（2026-08 實測 325 檔長到 70MB）。
   • 為什麼要加長邊條件：舊規則只看檔案大小，壓得好的大圖會漏掉 ——
     實測 2536×1288 的 JPEG 只有 247KB，原封不動落地，88px 寬的封面得解碼 13MB 的點陣圖。
     2026-11-16 唯讀統計：og-cache 可解析的 369 張裡，長邊 > 1280 卻 ≤ 300KB 的有 65 張。
   • 尺寸從檔頭讀（dims.js 的 imageSizeFromBytes），不為了量尺寸多解碼一次；
     讀不出來（AVIF、壞檔）就只看檔案大小，等於舊規則。
   • 1280＝thumbs.js 的 THUMB_MAX × 2，直接共用常數不另寫數字：
     那支用它當「原圖解碼成本開始有感」的分界（640～1280 那段解碼本來就不貴）。
     注意 thumbs.js「夠小、不必做縮圖」本身是 THUMB_MAX（640），這裡刻意沒有用到 640 ——
     那會把幾乎所有標準 1200×630 的 og 圖都重新編碼，連帶把有透明的 PNG 底變黑。
   • 高度也要限（OG_MAX_EDGE）：只限寬的話直式長圖縮完還是很大（1080×4000 → 640×2370），
     而且縮完的結果自己就會再踩到長邊門檻。 */
const OG_FAIL_TTL = 15 * 60 * 1000;
const OG_MAX_IMAGE_BYTES = 300 * 1024;
const OG_DOWNSCALE_WIDTH = 640;
const OG_MAX_EDGE = THUMB_MAX * 2;

/* 長寬比索引裡，同一個筆記／檔案路徑可能對應三種 key。
   刪除／改名時三種都要一起清或搬，少一種就會留下永遠回收不掉的孤兒。 */
const DIM_KEY_PREFIXES = ['', 'og:', 'pdf:'];

/* 外掛專屬圖示（2026-07-20）：三個互扣的圓角方塊＝卡片牆意象。
   ⚠️ addIcon() 的內容必須適配 0 0 100 100 的 viewBox，但原稿是 24×24
   → 包一層 scale(4.16667)（24 × 4.16667 = 100，幾何不變形）。
   fill 用 currentColor，圖示才會跟著主題明暗與 hover 狀態變色。 */
// 編輯風索引卡的最小欄寬（2026-07-20）：縮圖 94px + 左右內距，再窄標題/日期會擠在一起。
const GN_EDITORIAL_MIN_COL = 150;

const GN_ICON_ID = 'gallery-navigator';
/* 線條版 logo（2026-08-01 圖稿再更新）。原稿：vault 的 img/icon-line.svg（18.5×19.4，直式）
   換算：addIcon() 要求適配 0 0 100 100
     • 等比 scale 80/19.4 = 4.12371（取長邊，內容佔 80%、留 10% 邊距）
     • 渲染後 76.29 × 80.00 → translate(11.86, 10) 置中
     • 縮放倍率與前幾版相同 → 換圖稿不會忽大忽小
   ⚠️ 原稿的 stroke 是 #000（Illustrator 匯出），一定要改成 currentColor，
      否則深色主題下會變成看不見的黑線，也不會跟著 hover 變色。
   ⚠️ 線寬**不能在這裡控制**：Obsidian 有一條 `svg.svg-icon { stroke-width: var(--icon-stroke) }`，
      CSS 會蓋掉 SVG 的 presentation attribute。實際粗細由 gallery.css 的
      `.svg-icon.gallery-navigator` 決定（那裡把 --icon-stroke 按 100/24 放大還原）。
      這裡留 stroke-width="2" 只是萬一 class 沒掛上時的保底值。
   註：原稿裡兩個方框各被畫了兩次（幾何相同、只差 .9 / 1 的線寬，Illustrator 的重複圖層）。
      我們統一線寬後兩份會完全重疊，所以這裡只留一份，視覺零差異。
      兩個方框刻意不同大小（右上 4.5、左下 4.3），照原稿保留。 */
const GN_ICON_SVG =
  '<g transform="translate(11.86 10) scale(4.12371)" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-miterlimit="10">' +
  '<path d="M10.4,7.1V2.4c0-1-.9-1.9-1.9-1.9H2.4c-1.1,0-1.9.8-1.9,1.9v6.1c0,1.1.8,1.9,1.9,1.9h3.9c1.1,0,1.9.9,1.9,1.9v4.7c0,1,.9,1.9,1.9,1.9h6c1,0,1.9-.9,1.9-1.9v-6.1c0-1.1-.9-1.9-1.9-1.9h-3.9c-1.1,0-1.8-.9-1.8-1.9h0Z"/>' +
  '<rect x="13.5" y="1.5" width="4.5" height="4.5" rx="1.4" ry="1.4"/>' +
  '<rect x=".9" y="13.7" width="4.3" height="4.3" rx="1.3" ry="1.3"/>' +
  '</g>';


/* ===== 併發閘（2026-08-12）=====
 *
 * og:image 抓取與 PDF 首頁渲染，過去都是「卡片捲進視野就直接 async 起跑」，完全沒有上限。
 * 一屏 20–40 張卡同時觸發時：
 *   • og  → 數十個併發 requestUrl 互搶頻寬，誰都慢
 *   • PDF → 同時 readBinary + pdfjs 解多份大檔，峰值記憶體爆掉（iOS WebView 會被系統砍掉）
 * thumbs.js 開頭就寫明「併發一定要壓住」，這裡等於同一個問題換個檔案格式重演一次。
 *
 * 三個設計重點（與 ThumbCache._pump 同一套）：
 *   1. LIFO：後進先出。使用者剛捲到的那一屏優先，跟捲動方向一致。
 *   2. dropPending()：換資料夾／換頁時丟掉還沒開工的（已在飛的無法中斷，
 *      但呼叫端有 card.isConnected 檢查會自行放棄）。
 *   3. per-key in-flight 去重：run() 回傳「工作結果」而不是直接操作 DOM，
 *      虛擬牆把同一張卡卸載再掛回來時共用同一個 promise，兩邊都拿得到結果。
 */
/* 「排隊中被丟掉」的哨兵值，與「做過了但失敗（null）」區分開 —— 見 dropPending() */
const GATE_DROPPED = Symbol('gate-dropped');

class TaskGate {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.busy = 0;
    this.queue = [];             // { key, fn, resolve }
    this.inflight = new Map();   // key → promise
  }

  /** 排入一件工作；同 key 正在進行中就共用它的 promise。回傳 fn 的結果（失敗為 null） */
  run(key, fn) {
    const hit = this.inflight.get(key);
    if (hit) return hit;
    let resolve;
    const p = new Promise((r) => { resolve = r; });
    this.inflight.set(key, p);
    this.queue.push({ key, fn, resolve });
    this._pump();
    return p;
  }

  _pump() {
    while (this.busy < this.limit && this.queue.length) {
      const item = this.queue.pop();   // LIFO
      this.busy++;
      Promise.resolve().then(() => item.fn()).then(
        (v) => this._done(item, v),
        () => this._done(item, null),
      );
    }
  }

  _done(item, value) {
    this.busy--;
    this.inflight.delete(item.key);
    item.resolve(value);
    this._pump();
  }

  /* 還沒開工的一律放棄（換頁／換資料夾）。
     ⚠️ 等待者拿到的是 GATE_DROPPED 而**不是** null：兩者必須分得開。
        null = 這件事做過了但失敗（已寫負快取，不該重試）；
        GATE_DROPPED = 根本沒開始，呼叫端要把卡片放回觀察佇列，否則那張卡會
        永久停在無圖狀態（IntersectionObserver 早就 unobserve 了）。
        兩個閘掛在 plugin 上、由所有畫廊面板共用，所以同時開兩個面板時，
        A 面板換資料夾就會丟掉 B 面板還在排隊的任務——沒有重排路徑的話 B 就中獎。 */
  dropPending() {
    const pending = this.queue.splice(0, this.queue.length);
    for (const item of pending) {
      this.inflight.delete(item.key);
      item.resolve(GATE_DROPPED);
    }
  }
}

/* 輸入法正在組字嗎（2026-09-30）。
   注音／倉頡選字時按 Enter 是「確認這個字」、按 Esc 是「取消選字」，那一下 keydown 照樣會送到
   輸入框上。不擋的話：新資料夾打到一半按 Enter 選字就直接建立、改名時按 Esc 取消選字
   卻把整個改名取消、搜尋打到一半按 Esc 直接關掉搜尋。
   keyCode 229 是舊版 WebKit 的表示法（那時還沒有 isComposing）。 */
function isImeKey(e) {
  return !!(e && (e.isComposing || e.keyCode === 229));
}

/* 左樹鍵盤導覽認得的列（2026-11-24）：資料夾列＋根目錄列。
   不用 [data-path]：標籤列也有 data-path（見 folderRowEls 的說明）。 */
const TREE_KB_SEL = '.gn-tnode[data-gn-folder], .gn-tnode[data-gn-root]';

// 穩健複製：優先 clipboard API，失敗退回 textarea+execCommand（手機 webview 常需要），並給提示
// okMsg：自訂成功提示（例如批次複製時顯示筆數，避免把整串多行內容塞進 Notice）
async function copyToClipboard(text, okMsg) {
  const shown = okMsg || (text.length > 40 ? text.slice(0, 40) + '…' : text);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      new Notice(t('Copied: {{text}}', { text: shown }));
      return true;
    }
  } catch (e) { /* 落到 fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    new Notice(ok ? t('Copied: {{text}}', { text: shown }) : t('Copy failed'));
    return ok;
  } catch (e) {
    new Notice(t('Copy failed'));
    return false;
  }
}


/* ===== 常數 / 資料邏輯 ===== */

const VIEW_TYPE = 'gallery-navigator';
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

/* 卡片主色快取上限（key = path:mtime，逛過的每張圖都會留一筆 → 沒上限就是單調成長）。
   ⚠️ 2026-08-09：這行原本夾在另一個模組的常數群裡，該模組整段移除時被一起掃掉 →
      autoTintCard() 執行期噴 ReferenceError、整面卡片牆白掉。
      常數要放在**它服務的功能**旁邊，不要因為「剛好有空位」就插在別人的區塊中間。 */
const TINT_CACHE_MAX = 2000;

/* 取圖片主色（2026-07-20，自動卡片底色用）
   畫進 16×16 canvas（只有 256 像素，成本可忽略）讀像素，**量化分組取最多的一群**——
   不用「全圖平均」，因為平均值幾乎都會變成灰泥色，看不出圖片個性。
   略過近黑/近白/透明像素，否則多數圖只會取到黑白邊框色。
   canvas 讀 vault 圖片不會被 CORS 汙染（外掛既有的 toJpeg / PDF 縮圖已證實）。 */
function gnDominantColor(img) {
  try {
    const N = 16;
    const c = document.createElement('canvas');
    c.width = N; c.height = N;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, N, N);
    const d = ctx.getImageData(0, 0, N, N).data;

    const buckets = new Map();     // 只裝「有顏色」的像素（近黑/近白排除）
    let total = 0;                 // 全部非透明像素
    const light = [0, 0, 0, 0];    // 近白像素的累加（保留米白/象牙白的實際色調）
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;                       // 透明
      const r = d[i], g = d[i + 1], b = d[i + 2];
      total++;
      if (Math.min(r, g, b) > 232) { light[0] += r; light[1] += g; light[2] += b; light[3]++; continue; }
      if (Math.max(r, g, b) < 24) continue;               // 近黑：不當主色（混進淺底也只是灰）
      const key = (r >> 5) + ',' + (g >> 5) + ',' + (b >> 5);            // 量化成 8 階
      const rec = buckets.get(key) || [0, 0, 0, 0];
      rec[0] += r; rec[1] += g; rec[2] += b; rec[3]++;
      buckets.set(key, rec);
    }
    if (!total) return null;

    // ① 白底圖 → 就用白（2026-07-20 使用者要求）。
    //    近白像素過半即視為白底；回傳它們的平均，米白/象牙白會被保留而不是硬套純白。
    if (light[3] / total > 0.45) {
      return [Math.round(light[0] / light[3]), Math.round(light[1] / light[3]), Math.round(light[2] / light[3])];
    }
    // ② 否則取「有顏色」像素裡最多的一群當主色（白邊/黑邊不會搶走整張卡的顏色）
    let best = null;
    for (const rec of buckets.values()) if (!best || rec[3] > best[3]) best = rec;
    if (!best) {
      // 整張都是近白/近黑 → 用近白平均（有的話），否則放棄
      if (light[3]) return [Math.round(light[0] / light[3]), Math.round(light[1] / light[3]), Math.round(light[2] / light[3])];
      return null;
    }
    return [Math.round(best[0] / best[3]), Math.round(best[1] / best[3]), Math.round(best[2] / best[3])];
  } catch (e) { return null; }   // 解碼未完成等狀況 → 放棄，維持原底色
}
const INVISIBLE = /[​‌‍⁠﻿￼]/g;

/* ===== 資料邏輯(移植自 Collections code.md) ===== */

function tagsOf(cache) {
  const set = new Set();
  const fm = cache && cache.frontmatter;
  if (fm && fm.tags) {
    (Array.isArray(fm.tags) ? fm.tags : [fm.tags])
      .forEach((x) => set.add('#' + String(x).replace(/^#/, '')));
  }
  ((cache && cache.tags) || []).forEach((o) => set.add(o.tag));
  return [...set];
}

// 從筆記取「代表連結」：優先 frontmatter.source，否則內文第一個 http(s) 網址
function firstExternalUrl(frontmatter, content) {
  const fromFm = frontmatter && frontmatter.source;
  if (fromFm && /^https?:\/\//i.test(String(fromFm).trim())) return String(fromFm).trim();
  const m = String(content || '').match(/https?:\/\/[^\s)\]"'<>]+/i);
  return m ? m[0] : null;
}

// 從網頁 HTML 解析預覽圖：og:image → twitter:image → 第一張 <img>。回傳絕對網址或 null
function ogImageFrom(html, pageUrl) {
  if (!html) return null;
  const pick = (re) => { const m = html.match(re); return m ? m[1] : null; };
  let src =
    pick(/<meta[^>]+property=["']og:image(?::url)?["'][^>]+content=["']([^"']+)["']/i) ||
    pick(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::url)?["']/i) ||
    pick(/<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/i) ||
    pick(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image(?::src)?["']/i) ||
    pick(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i) ||
    pick(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i);
  if (!src) return null;
  src = src.replace(/&amp;/g, '&').trim();
  try { return new URL(src, pageUrl).href; } catch (e) { return src; }
}

// 由字串產生短雜湊（給連結預覽快取檔命名，穩定且無特殊字元）
function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// 解析封面：frontmatter.cover → 後備:內文第一張嵌入圖。支援 ![[...]]、外部網址、去隱形字元。
// 回傳 { src, file }：file 是封面在 vault 裡的 TFile（外部網址沒有檔案，為 null）。
// 卡片牆要靠 file 走縮圖快取（thumbs.js 只吃 TFile），所以兩者一起回傳。
function coverResolve(app, cache, path) {
  let raw = cache && cache.frontmatter ? cache.frontmatter.cover : null;
  if (raw == null) {
    const emb = ((cache && cache.embeds) || [])
      .find((e) => IMG_EXT.test(String(e.link).split('|')[0].split('#')[0]));
    raw = emb ? emb.link : null;
    if (raw == null) return null;
  }
  let s = String(raw).replace(INVISIBLE, '').trim();
  if (/^https?:\/\//i.test(s)) return { src: s, file: null };
  const m = s.match(/!?\[\[([^\]]+)\]\]/);
  if (m) s = m[1];
  s = s.split('|')[0].split('#')[0].trim();
  if (!s) return null;
  const f = app.metadataCache.getFirstLinkpathDest(s, path);
  return f ? { src: app.vault.getResourcePath(f), file: f } : null;
}
function coverSrc(app, cache, path) {
  const r = coverResolve(app, cache, path);
  return r ? r.src : null;
}

/* ===== 封面解析快取（2026-08-05）=====
   md 的封面要跑 getFileCache + 3 條 regex + getFirstLinkpathDest + getResourcePath。
   4000 檔的資料夾每次 render / 每次標籤篩選 / 搜尋牆每 150ms 重繪都全量重算一遍，
   是「點資料夾第一下卡頓」的主因。這裡以 path 為 key、mtime 當版本快取結果。

   失效（invalidateCoverCache）：
     • metadataCache 'changed' → 只清那一筆（mtime 可能已更新但 cache 還是舊的，
       光靠 mtime 比對會把過期結果永久黏住）
     • vault create / delete / rename → 整份清掉（封面可能指向別的檔案，
       那個檔案被改名/刪除時 md 自己的 mtime 不會變） */
const _coverCache = new Map();   // path → { mtime, src, file }
function invalidateCoverCache(path) {
  if (path) _coverCache.delete(path); else _coverCache.clear();
}
function coverEntry(app, f, isImg) {
  const hit = _coverCache.get(f.path);
  if (hit && hit.mtime === f.stat.mtime) return hit;
  const r = isImg
    ? { src: app.vault.getResourcePath(f), file: f }
    : coverResolve(app, app.metadataCache.getFileCache(f), f.path);
  if (_coverCache.size > 20000) _coverCache.clear();   // 上限防呆，成本只是重算一次
  const ent = { mtime: f.stat.mtime, src: r ? r.src : null, file: r ? r.file : null };
  _coverCache.set(f.path, ent);
  return ent;
}
function coverFor(app, f, isImg) {
  return coverEntry(app, f, isImg).src;
}
/* 封面在 vault 裡的圖檔（TFile）；外部網址或沒有封面時為 null。
   與 coverFor 共用同一份快取，不會多解析一次。 */
function coverFileFor(app, f, isImg) {
  return coverEntry(app, f, isImg).file || null;
}

function itemFromFile(app, f) {
  const isImg = IMG_EXT.test(f.path);
  const it = {
    file: f,
    name: f.basename,
    ext: (f.extension || '').toLowerCase(),
    isImg,
    ctime: f.stat.ctime,
    mtime: f.stat.mtime,
  };
  /* src（封面）惰性求值：被標籤篩選掉、或根本沒進到可視範圍的項目完全不用算。
     圖片檔本身即封面（免讀 cache）；md 才讀 frontmatter/內文封面；其他檔型無封面。 */
  Object.defineProperty(it, 'src', {
    enumerable: true,
    configurable: true,
    get() {
      const v = coverFor(app, f, isImg);
      // 求過一次就把 getter 換成一般欄位，之後連 Map 查詢都省
      Object.defineProperty(it, 'src', { value: v, writable: true, enumerable: true, configurable: true });
      return v;
    },
    set(v) {
      Object.defineProperty(it, 'src', { value: v, writable: true, enumerable: true, configurable: true });
    },
  });
  return it;
}

// 非圖片、無封面的檔型 → 對應的 lucide 圖示
// 自訂資料夾圖示：闔起＝實心填滿（明顯關閉）、展開＝線框開啟（明顯打開），差異大、不依賴 lucide
const FOLDER_CLOSED_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>';
const FOLDER_OPEN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>';

/* SVG 樣板快取（2026-08-05）：同一個圖示在樹上每一列都要一份，
   以前每列都 new DOMParser() 重解一次（>100 列的子樹就是 100 次解析）。
   改成每種圖示只解析一次存成樣板，之後一律 cloneNode(true)。
   ⚠️ 樣板本身永遠不掛到畫面上，只當複製來源。 */
const _svgTpl = new Map();
function svgClone(key, make) {
  let tpl = _svgTpl.get(key);
  if (tpl === undefined) { tpl = make() || null; _svgTpl.set(key, tpl); }
  return tpl ? tpl.cloneNode(true) : null;
}

// SVG 常數 → DOM（不用 innerHTML：上架審查會標記，且 DOMParser 同樣快）
function setSvg(el, svg) {
  el.textContent = '';
  try {
    const node = svgClone(svg, () => {
      // ⚠️ 一定要用 text/html 模式：SVG 常數沒寫 xmlns，XML 模式解析出來的 <svg>
      //   是「無命名空間元素」，掛上去不會渲染（2026-07-18 圖示消失事故）。
      //   HTML 解析器會把 <svg> 當外來內容、自動給正確命名空間——跟 innerHTML 行為一致。
      const parsed = new DOMParser().parseFromString(svg, 'text/html').body.firstElementChild;
      if (!parsed || !parsed.tagName || parsed.tagName.toLowerCase() !== 'svg') return null;
      return document.importNode(parsed, true);
    });
    if (node) el.appendChild(node);
  } catch (e) {}
}

/* lucide 圖示的樣板版：setIcon() 每次呼叫都要重建一次 SVG，
   樹列的箭頭、卡片的檔型圖示都是「同一個圖示畫幾百次」。
   取不到樣板（API 行為改變）時自動退回原生 setIcon。 */
function setIconCached(el, name) {
  try {
    const node = svgClone('lucide:' + name, () => {
      const tmp = document.createElement('span');
      setIcon(tmp, name);
      return tmp.firstElementChild || null;
    });
    if (node) { el.textContent = ''; el.appendChild(node); return; }
  } catch (e) {}
  setIcon(el, name);
}

function setFolderIcon(el, open) {
  setSvg(el, open ? FOLDER_OPEN_SVG : FOLDER_CLOSED_SVG);
}

/* 樹列的圖示欄（2026-07-31）：圖示與展開箭頭疊在同一格，hover 時交叉淡入。
   以前是「箭頭一欄 + 圖示一欄」，箭頭欄對不能展開的資料夾永遠是空的，
   白白吃掉 26px 又讓視線多一個落點。合併後列更緊湊，而且因為兩者疊在
   同一格，有沒有箭頭都不會讓列寬跳動。
   回傳 { slot, thumb, caret }；不需要箭頭的列（根目錄、最愛）不碰 caret 即可。 */
function makeIconSlot(row) {
  const slot = row.createSpan('gn-tslot');
  const thumb = slot.createSpan('gn-tthumb');
  const caret = slot.createSpan('gn-tcaret');
  return { slot, thumb, caret };
}

function iconForExt(ext) {
  if (ext === 'canvas') return 'frame';        // 畫布（artboard 風）
  if (ext === 'pdf') return 'file-text';
  if (ext === 'base') return 'layout-grid';    // 圖庫（2x2 四格）
  if (/^(mp4|mov|webm|mkv|avi|m4v)$/.test(ext)) return 'file-video';
  if (/^(mp3|wav|m4a|flac|ogg|aac)$/.test(ext)) return 'file-audio';
  if (/^(zip|rar|7z|gz|tar)$/.test(ext)) return 'file-archive';
  return 'file';
}

// 排序選項：value → { label, fn }
/* 名稱排序用的比較器（2026-11-24）。
   以前每次比較都呼叫 a.localeCompare(b, 'zh-Hant')：帶 locale 參數時，引擎可能每一次呼叫
   都要重新解析 locale、建立排序器（視引擎實作而定），4000 張卡排一次就是數萬次比較。依規格，
   localeCompare(b, locales) 等同 new Intl.Collator(locales).compare(a, b)（原本沒帶 options，
   這裡也不帶），所以結果完全一致，只是建一次重複使用。
   compare 是 getter 回傳的綁定函式，可以直接拆下來用。 */
const cmpZhHant = new Intl.Collator('zh-Hant').compare;

/* 排序。icon 是給工具列的「輪播式排序鈕」用的（2026-08-10）——
   點一下換下一種，圖示直接反映目前的排序，不開選單。
   ⚠️ 物件的 key 順序就是輪播順序，調整順序前先想清楚：
      新→舊 → 舊→新 是同一個維度的反向，擺在一起切換最直覺；A→Z / Z→A 同理。 */
const SORTS = {
  new: { label: 'Newest first', icon: 'arrow-down-wide-narrow', fn: (a, b) => b.ctime - a.ctime },
  old: { label: 'Oldest first', icon: 'arrow-up-wide-narrow', fn: (a, b) => a.ctime - b.ctime },
  mod: { label: 'Recently modified', icon: 'history', fn: (a, b) => b.mtime - a.mtime },
  /* ⚠️ 是 `arrow-down-az` 不是 `arrow-down-a-z`。lucide 後來把這兩顆改名加了連字號，
     但 Obsidian 內建的是**改名前**的版本 —— 用新名字不會報錯，只是靜靜地畫不出圖示
     （setIcon 找不到就什麼都不做）。加圖示前先確認名字在這個 Obsidian 版本裡存在。 */
  az: { label: 'Name A→Z', icon: 'arrow-down-az', fn: (a, b) => cmpZhHant(a.name, b.name) },
  za: { label: 'Name Z→A', icon: 'arrow-up-az', fn: (a, b) => cmpZhHant(b.name, a.name) },
};
const SORT_KEYS = Object.keys(SORTS);
/* 合法的圖片卡版面。單一來源，全域設定與資料夾覆寫都用它驗證 ——
   下架某個版面時只要從這裡拿掉，舊 data.json 裡的殘值就會自動退回預設。 */
const GN_LAYOUTS = ['overlay', 'stacked', 'editorial'];
function sortItems(items, key) {
  const s = SORTS[key] || SORTS.new;
  return items.slice().sort(s.fn);
}

// 製作日期小字：YYYY-MM-DD
function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// 資料夾卡片配色（扁平色塊風格）。emoji 當選單裡的顏色提示
const PALETTE = [
  { key: 'red', label: 'Coral', bg: '#ef5130', fg: '#1a1a1a' },
  { key: 'orange', label: 'Orange', bg: '#f2913d', fg: '#1a1a1a' },
  { key: 'yellow', label: 'Yellow', bg: '#e9cf5a', fg: '#1a1a1a' },
  { key: 'green', label: 'Green', bg: '#7fbf94', fg: '#12321f' },
  { key: 'teal', label: 'Teal', bg: '#63c0c9', fg: '#0f343a' },
  { key: 'blue', label: 'Blue', bg: '#3a5fc4', fg: '#f5f5f5' },
  { key: 'pink', label: 'Pink', bg: '#e0518f', fg: '#1a1a1a' },
  { key: 'sand', label: 'Sand', bg: '#e6d9b0', fg: '#2a2a2a' },
  { key: 'grey', label: 'Grey', bg: '#b8b3a8', fg: '#1a1a1a' },
  { key: 'black', label: 'Black', bg: '#1c1c1c', fg: '#f0f0f0' },
];
const PALETTE_BY_KEY = Object.fromEntries(PALETTE.map((p) => [p.key, p]));

// 卡片底色票（先 8 色，之後可自行改 bg/fg 色號；fg = 對比字色）
const CARD_PALETTE = [
  { key: 'c-red',    label: 'Red', bg: '#fbe0da', fg: '#5a1c0f' },
  { key: 'c-orange', label: 'Orange', bg: '#fbe6cd', fg: '#5a3410' },
  { key: 'c-yellow', label: 'Yellow', bg: '#f8f1cc', fg: '#4f4610' },
  { key: 'c-green',  label: 'Green', bg: '#dbeede', fg: '#153a22' },
  { key: 'c-teal',   label: 'Teal', bg: '#d2ecef', fg: '#0d3a40' },
  { key: 'c-blue',   label: 'Blue', bg: '#dbe3f6', fg: '#152a5a' },
  { key: 'c-pink',   label: 'Pink', bg: '#f8dbe9', fg: '#5a1636' },
  { key: 'c-grey',   label: 'Grey', bg: '#e5e3de', fg: '#2a2a2a' },
];
const CARD_PALETTE_BY_KEY = Object.fromEntries(CARD_PALETTE.map((p) => [p.key, p]));
/* 把色票套到卡片上。只給 CSS 兩個「原料」，哪個當底、哪個當字由 CSS 依亮／深色決定
   （見 gallery.css「卡片底色（feature 1）」）：深色主題會反過來用深色調當底。
   行內 background 仍然要設（行內樣式才贏得過各版型的卡片底色規則），只是值改成變數。 */
function applyCardColor(el, cp) {
  el.style.setProperty('--gn-card-tone', cp.bg);
  el.style.setProperty('--gn-card-ink', cp.fg);
  el.style.background = 'var(--gn-colored-bg)';
}

// 自動配色用的彩色子集（排除米/灰/黑，讓預設更繽紛）
const AUTO_KEYS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'pink'];
function paletteFor(item, colors) {
  const chosen = colors && colors[item.folder.path];
  if (chosen && PALETTE_BY_KEY[chosen]) return PALETTE_BY_KEY[chosen];
  let h = 0;                                       // 用名稱雜湊出穩定的預設色
  for (let i = 0; i < item.name.length; i++) h = (h * 31 + item.name.charCodeAt(i)) >>> 0;
  return PALETTE_BY_KEY[AUTO_KEYS[h % AUTO_KEYS.length]];
}

// 從原始 md 抽出乾淨的預覽文字（去 frontmatter / 圖片 / 連結語法），最多 maxLines 行
function extractPreview(raw, maxLines) {
  let text = raw;
  if (text.startsWith('---')) {                       // 去 YAML frontmatter
    const end = text.indexOf('\n---', 3);
    if (end !== -1) {
      const nl = text.indexOf('\n', end + 1);
      text = nl !== -1 ? text.slice(nl + 1) : '';
    }
  }
  const out = [];
  let inCode = false;
  for (const line of text.split('\n')) {
    if (out.length >= maxLines) break;
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('```')) { inCode = !inCode; continue; }
    if (inCode) { out.push(t); continue; }
    if (/^!\[\[.*\]\]$/.test(t)) continue;            // 內嵌圖片
    if (/^!\[.*\]\(.*\)$/.test(t)) continue;          // 外部圖片
    if (/^https?:\/\/\S+$/.test(t)) continue;          // 純網址行
    if (/^([-*_])(?:\s*\1){2,}$/.test(t)) continue;    // 水平分隔線（--- *** ___，可夾空白）
    // 表格分隔列（| --- | :--: |）：只由 | - : 空白組成，整行略過
    if (t.includes('|') && t.includes('-') && /^[|:\-\s]+$/.test(t)) continue;
    // 表格資料列：去頭尾的 |，各格清理後用「 · 」串起來，空格子略過。
    // 只認「| 開頭」的行，避免一般句子裡的 | 被誤當表格。
    // 格子裡的 \|（例如 [[筆記\|別名]]）是跳脫，不算分隔，先換成佔位字元再切。
    if (t.startsWith('|')) {
      const cells = t.replace(/\\\|/g, '\u0000')
        .replace(/^\|/, '').replace(/\|$/, '')
        .split('|')
        .map((c) => previewInline(c.replace(/\u0000/g, '|')))
        .filter(Boolean);
      if (cells.length) out.push(cells.join(' · '));
      continue;
    }
    if (/^[-*+]\s+\[[ xX]\]$/.test(t)) continue;       // 空白的待辦項目
    let head = t
      .replace(/^#{1,6}\s+/, '');                      // 標題符號
    if (head.startsWith('>')) {
      head = head.replace(/^>\s?/, '');                // 引用
      // Callout 標頭：> [!type]+ 標題 → 只留標題；沒有標題就整行略過
      if (/^\[![^\]]+\]/.test(head)) {
        head = head.replace(/^\[![^\]]+\][+-]?\s*/, '');
        if (!head) continue;
      }
    }
    head = head
      .replace(/^[-*+]\s+\[[ xX]\]\s+/, '• ')          // 待辦清單（- [ ] / - [x]）
      .replace(/^[-*+]\s+/, '• ')                      // 清單
      .replace(/^\d+\.\s+/, '');                       // 數字清單
    const s = previewInline(head);
    if (s) out.push(s);
  }
  return out.join('\n');
}

// extractPreview 的行內清理（嵌圖、wiki／md 連結、強調符號）；表格每一格也共用這一段
function previewInline(s) {
  return s
    .replace(/!\[\[[^\]]+\]\]/g, '')                 // 行內嵌圖
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')   // wiki 別名
    .replace(/\[\[([^\]]+)\]\]/g, '$1')              // wiki 連結
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')         // md 連結
    .replace(/[*_`~]/g, '')                          // 強調符號
    .trim();
}


function subFolders(folder) {
  return folder.children
    .filter((c) => c instanceof TFolder)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function notesIn(app, folder) {
  return folder.children
    .filter((c) => c instanceof TFile)
    .map((f) => itemFromFile(app, f));
}

// 遞迴收集資料夾底下所有子孫檔案（攤平模式用）；跳過隱藏的子資料夾
function notesInDeep(app, folder, hiddenSet) {
  const out = [];
  const hidden = hiddenSet || new Set();
  const walk = (fo) => {
    for (const ch of fo.children) {
      if (ch instanceof TFolder) { if (!hidden.has(ch.path)) walk(ch); }
      else if (ch instanceof TFile) out.push(itemFromFile(app, ch));
    }
  };
  walk(folder);
  return out;
}

/* 路徑字串或 TFile 都收，一律回 TFile / null。
   ⚠️ 為什麼需要這層：buildTagIndex() 的 map 存的是 **TFile 物件**（不是路徑字串），
      而 renameTag / renameTagInBody / deleteTag 都把它當路徑餵給 getAbstractFileByPath()。
      原生實作是 `this.fileMap.hasOwnProperty(e) ? this.fileMap[e] : null`，
      物件會被轉成 "[object Object]" → 永遠查無 → `instanceof TFile` 檢查把**每一個**
      檔案都跳過，改名靜默失敗（顯示「已更新 0 則筆記」且不報錯）。
      統一走這個函式，之後兩種型別都不會再踩到。 */
function asFile(app, p) {
  return p instanceof TFile ? p : app.vault.getAbstractFileByPath(p);
}

/* 反向連結索引：被引用的路徑 → 引用它的來源路徑 Set。
   resolvedLinks 的方向是 src → { target: 次數 }，要問「誰引用了我」只能反查。
   ⚠️ 舊寫法是在 candidate 迴圈**裡面**跑 `for (const src of Object.keys(res))`，
      每個附件都重新配置一次全 vault 長度的陣列 → O(附件數 × vault 大小)。
      多選 200 則圖多的筆記時 candidate 可達上千個，乘上萬檔 vault 就是上千萬次迭代，
      刪除確認框會凍住好幾秒。改成一次 O(V+E) 建表，之後每個 candidate 都是 O(1) 查詢。 */
function buildBacklinkIndex(mc) {
  const res = mc.resolvedLinks || {};
  const back = new Map();
  for (const src of Object.keys(res)) {
    const targets = res[src];
    if (!targets) continue;
    for (const tgt of Object.keys(targets)) {
      let s = back.get(tgt);
      if (!s) { s = new Set(); back.set(tgt, s); }
      s.add(src);
    }
  }
  return back;
}

/* 只算資料夾底下的檔案總數（樹狀清單用；不排序、不讀 metadata，比 folderStats 輕很多）

   ⚠️ 這個函式在 buildLevel 裡對**每個可見的兄弟資料夾**都會被呼叫一次，
      而每次都遞迴走完整個子樹。第一層所有兄弟的子樹加起來就是整個 vault，
      所以光是畫根層就已經 O(全 vault 檔案數)；每展開一層，該層子樹又被重走一遍。
      而 refreshTree() 掛在展開／收合／拖曳排序／最愛開合等**所有**左樹互動上
      —— 等於每點一次資料夾箭頭都付一次全 vault 走訪的稅。

   解法：以 folder.path 為 key 快取，而且遞迴時也走快取
   （子資料夾的數字算過就直接取用，同一批檔案不會被重複數 D 次）。
   結構改變（create/delete/rename）時由 invalidateFolderCounts() 整個清掉。 */
const _folderCountCache = new Map();
function invalidateFolderCounts() { _folderCountCache.clear(); }
function folderFileCount(folder) {
  const hit = _folderCountCache.get(folder.path);
  if (hit !== undefined) return hit;
  let n = 0;
  for (const ch of folder.children) {
    if (ch instanceof TFolder) n += folderFileCount(ch);   // 走快取，不重新遞迴整棵子樹
    else n++;
  }
  _folderCountCache.set(folder.path, n);
  return n;
}


// 依使用者自訂順序排列資料夾；未排過的(新資料夾)按名稱排在最後
function orderFolders(items, savedOrder) {
  const byName = (a, b) => cmpZhHant(a.name, b.name);
  if (!Array.isArray(savedOrder) || !savedOrder.length) return items.slice().sort(byName);
  const idx = new Map(savedOrder.map((p, i) => [p, i]));
  return items.slice().sort((a, b) => {
    const ia = idx.has(a.folder.path) ? idx.get(a.folder.path) : Infinity;
    const ib = idx.has(b.folder.path) ? idx.get(b.folder.path) : Infinity;
    return ia !== ib ? ia - ib : byName(a, b);
  });
}

/* ===== 資料夾自訂圖示 ===== */

/* 可選圖示清單。用官方的 getIconIds()、**不自己維護一份名單** ——
   ⚠️ setIcon() 找不到名字時是「靜靜地什麼都不畫」，不報錯也不留 console 訊息
      （2026-08-10 的 arrow-down-a-z 就是這樣踩到的）。手寫名單一旦跟 Obsidian
      版本對不上，使用者選了就是一個看不見的圖示，而且完全無從察覺。
   只留 lucide-*：其餘是各外掛用 addIcon() 註冊的，換個 vault／停用外掛就消失，
   拿來當持久化的設定值不可靠。 */
let _iconIdCache = null;
function allIconIds() {
  if (_iconIdCache) return _iconIdCache;
  let ids = [];
  try { ids = (typeof getIconIds === 'function' ? getIconIds() : []) || []; } catch (e) { ids = []; }
  const lucide = ids.filter((id) => id.startsWith('lucide-'));
  _iconIdCache = (lucide.length ? lucide : ids).slice().sort();
  return _iconIdCache;
}
let _iconIdSet = null;
/** 這個圖示名現在還存在嗎（外掛移除／改版後舊設定會失效） */
function iconExists(name) {
  if (!name) return false;
  if (!_iconIdSet) _iconIdSet = new Set(allIconIds());
  return _iconIdSet.has(name);
}

/* 五個對話框（SwapImageModal、FolderSuggest、ConfirmModal、InputModal、IconPickerModal）已搬到 modals.js（2026-11-29）。
   modals.js 不能反過來 require 這支（會循環依賴），所以它要用的 gallery.js 東西在這裡注入。
   必須放在這個位置：IMG_EXT 是上方的 const，提早呼叫會撞到 TDZ 而丟 ReferenceError；
   對話框都是使用者操作時才 new，模組載入到這裡時已經注入完成。
   allIconIds 留在這支：它的 _iconIdCache／_iconIdSet 也給上方的 iconExists() 用，快取只能有一份。 */
initModals({ IMG_EXT, isImeKey, allIconIds, setIconCached });

/* ===== View ===== */

class GalleryView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.path = plugin.state.lastPath || '';
    this.showHidden = false;
    this.drag = null;         // { kind: 'note'|'folder', path }
    this.selected = new Set();   // 多選：檔案路徑
    this.selAnchor = null;       // 範圍選的錨點
    /* 資料夾多選（2026-08-18）—— 跟卡片的 selected 分開放，不共用。
       兩者的批次操作對象不同（檔案 vs 資料夾），混在一起「移動」會分不清該搬什麼。
       folderSelMode 是**手機專用**的選取模式：手機沒有 Cmd/Shift，
       改從長按選單的「選取多個」進入，進入後點整列就是加減選。 */
    this.selFolders = new Set();     // 多選：資料夾路徑
    this.folderSelAnchor = null;     // 資料夾範圍選的錨點
    this.folderSelMode = false;      // 手機：選取模式開關
    /* 手機的資料夾排序模式（2026-09-30）：長按選單「調整順序」進入，
       每列右側出現把手，按住上下拖即可排序（見 treereorder.js）。
       與選取模式互斥 —— 兩者都佔用列的右側，也都改寫「點一下列」的意思。 */
    this.folderReorderMode = false;
    /* 手機排序拖曳進行中（2026-11-24）。桌機的 HTML5 拖放會設 this.drag，
       refreshViews／syncToFile 看到就先不重畫；手機的把手拖曳走 treereorder.js，
       以前不會設任何旗標 → 拖到一半被重畫，把手被換掉，拖曳無聲中斷。
       拖曳中那幾條重畫改成記在 _reorderDeferred，放開後由 endTreeReorder() 補一次。 */
    this._treeReordering = false;
    this._reorderDeferred = null;   // { render: true, file: TFile }
    this._tagDirty = true;       // 標籤索引快取失效旗標（buildTagIndex 專用，用完會清掉）
    /* 世代編號：標籤相關資料每變動一次就 +1。
       ⚠️ 不能讓多個快取共用 _tagDirty 這個布林——先跑的那個會把旗標清掉，
          後跑的就永遠看不到「該失效」。每個快取記下自己算的時候是第幾代即可。 */
    this._tagGen = 0;
    this._folderTagsCache = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Gallery Navigator'; }
  getIcon() { return GN_ICON_ID; }   // 外掛專屬圖示（2026-07-20，取代原本的 egg 🥚）

  /* 被藏起來時累積的重畫要求，等真的顯示出來（尺寸重新量得到）才補畫。
     Obsidian 會在 leaf 尺寸變化與顯示時呼叫 onResize。 */
  onResize() {
    this.plugin.syncDrawerSkin();   // 抽屜開合／轉向 → 重算抽屜外觀（手機）
    const shown = this.contentEl && this.contentEl.clientWidth > 0;
    if (this._needsRender && shown) {
      this._needsRender = false;
      this.render();
    }
    /* 補做「因為看不見而做不了」的卡片定位（見 anchorActiveCard 的說明）。
       ⚠️ 先清旗標再執行：anchorActiveCard 在還沒排好版時可能又把它設回來，
          不先清的話這裡會變成每次 onResize 都重跑。 */
    if (this._pendingAnchor && shown) {
      const p = this._pendingAnchor;
      this._pendingAnchor = null;
      this.setActiveCard(p);
      this.settleScroll(() => {
        for (const el of this.cardElsFor(p)) el.addClass('gn-card-active');
        return this.anchorActiveCard(p);
      });
    }
  }

  async onOpen() {
    /* 同 syncToFile / refreshViews：寬度 0 時建出來的牆沒有排版（見 syncToFile 的說明）。
       開啟 Obsidian 時若畫廊收在側欄，這裡就會是 0 —— 先記旗標，等 onResize 再畫。 */
    if (this.contentEl && this.contentEl.clientWidth > 0) {
      this._needsRender = false;
      this.render();
    } else {
      this._needsRender = true;
    }
    // 開啟任一筆記時，若同步開著 → 定位到它的資料夾（從日曆開的會設跳過旗標）
    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      // 只跳過「從行事曆開的那個特定檔案」——用路徑比對，不用無差別旗標
      // （否則日記若已開著、不觸發 file-open，旗標會殘留 → 被之後點的連結誤消耗 → 連結不定位）
      if (file && this.plugin._skipSyncPath === file.path) { this.plugin._skipSyncPath = null; return; }
      if (!this.plugin.state.syncActive) return;
      if (this.isCanvasEmbed(file)) return;   // 在 Canvas 裡點圖片/內嵌節點 → 不要跳去 img/
      this.syncToFile(file);
    }));
    // 標籤索引快取失效：metadata 變動或檔案增刪改名時標記，下次用到才重建
    const markTagDirty = () => { this._tagDirty = true; this._tagGen++; };
    this.registerEvent(this.app.metadataCache.on('changed', markTagDirty));
    /* 'create' 在 Obsidian 啟動時會對「每個既有檔案」各發一次（數千次），
       延到 layout ready 後才註冊，避開啟動期洪水。 */
    let createAlive = true;
    this.register(() => { createAlive = false; });
    this.app.workspace.onLayoutReady(() => {
      if (!createAlive) return;
      this.registerEvent(this.app.vault.on('create', markTagDirty));
    });
    this.registerEvent(this.app.vault.on('delete', markTagDirty));
    this.registerEvent(this.app.vault.on('rename', markTagDirty));
    // 滑鼠在本視圖上時追蹤（給 Cmd+A 全選判斷用）
    this._hover = false;
    this.registerDomEvent(this.contentEl, 'mouseenter', () => { this._hover = true; });
    this.registerDomEvent(this.contentEl, 'mouseleave', () => { this._hover = false; });
    // Cmd/Ctrl+A 全選右側卡片；Esc 清除選取
    this.registerDomEvent(document, 'keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (/^(input|textarea)$/i.test(tag)) return;
      /* 筆記編輯器是 contenteditable 的 div，上面那條擋不到（2026-09-30）。
         以前：游標停在畫廊上、焦點在筆記裡按 Cmd+A → 被這裡 preventDefault，
         筆記沒有全選，反而整面牆的卡片被選起來（之後拖任一張就是整批搬移）。 */
      if (e.target && e.target.isContentEditable) return;
      if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
        if (this._hover && this._cardOrder && this._cardOrder.length) {
          e.preventDefault();
          this.selectAll();
        }
      } else if (e.key === 'Escape' && this._hover && this.selected && this.selected.size) {
        // 跟 Cmd+A 一樣要求滑鼠在本視圖上：否則在別的面板按 Esc 會順手清掉畫廊的多選
        this.clearSel();
      }
    });
  }

  async onClose() {
    // gn-leaf 掛在外層的 .workspace-leaf-content 上（不屬於 contentEl，empty() 清不到）
    // → 關閉時自己收回來，避免這個葉面板被別的 view 重用時殘留樣式
    if (this.contentEl && this.contentEl.parentElement) this.contentEl.parentElement.removeClass('gn-leaf');
    // 清理 observer，避免關閉分頁後殘留
    for (const m of (this._masonries || [])) { try { m.destroy(); } catch (e) {} }
    this._masonries = [];
    for (const v of (this._virtuals || [])) { try { v.destroyAll(); } catch (e) {} }
    this._virtuals = [];
    this._chunkDrawers = [];
    if (this._ogObserver) { this._ogObserver.disconnect(); this._ogObserver = null; }
    if (this._wallIO) { this._wallIO.disconnect(); this._wallIO = null; }
    if (this._paneRO) { this._paneRO.disconnect(); this._paneRO = null; }
    if (this._syncRaf) { cancelAnimationFrame(this._syncRaf); this._syncRaf = 0; }
    // 關閉分頁 → 停掉還在背景解圖的長寬比預取（下次 render 會自己重啟）
    if (this.plugin.dimPrefetch) this.plugin.dimPrefetch.cancel();
    // 掛在 body 上的浮層要一起收掉（它們不在 contentEl 內，empty() 清不到）
    this.closeMorePopover();
    this.closeListPopover();
  }

  // 重排目前這面牆的所有分區。延遲載入（內文預覽 / og:image / PDF 縮圖）會改變卡片高度，
  // 連結牆有兩個 grid，只重排其中一個會漏掉另一區 → 破版。
  // 重排所有瀑布流。（手機兩欄改用 transform 平移後，重排不會影響「顯示哪一欄」，這裡不必再顧捲動）
  /* node（可省略）＝內容真正變動的那個節點。給了就只重量那一張卡，
     沒給就全量重量（舊行為）。見 MasonryLayout.noteChanged。 */
  relayoutWalls(node) {
    for (const m of (this._masonries || [])) m.noteChanged(node || null);
    for (const v of (this._virtuals || [])) v.notifyContentChanged();
  }

  // 把左側樹定位到某檔案：展開祖先、選取資料夾、捲到位、標記 active 卡片
  // 這次 file-open 是不是「Canvas 裡的內嵌節點」造成的？
  // Canvas 的圖片/筆記節點各自是內嵌 leaf，點下去 Obsidian 會替那個檔案送 file-open，
  // 同步定位就會跳到 img/。真正在看的還是那張 Canvas → 這種事件一律略過。
  isCanvasEmbed(file) {
    const ws = this.app.workspace;
    /* 2026-11-24：workspace.activeLeaf 已棄用，改用 getActiveViewOfType。
       這裡要的就是「目前作用中的那個 leaf」（含 Canvas 節點的內嵌 leaf），
       getActiveViewOfType 讀的正是同一個 leaf，只是多一道型別檢查；
       Canvas 與內嵌的 Markdown 都是 ItemView 的子類別，所以語意不變。
       不用 getMostRecentLeaf()：它只看主編輯區，認不出內嵌 leaf。 */
    const view = ws.getActiveViewOfType(ItemView);
    const leaf = view && view.leaf;
    const type = view && typeof view.getViewType === 'function' ? view.getViewType() : '';
    // 目前這個分頁本身就是 Canvas，而開的檔又不是這張 Canvas → 是節點內嵌造成的
    if (type === 'canvas') {
      const cf = view.file;
      if (!file || !cf || file.path !== cf.path) return true;
      return false;
    }
    // 保險：active leaf 已被切成內嵌 leaf 時，用 DOM 判斷它是否住在 canvas 節點裡
    const el = leaf && leaf.containerEl;
    if (el && typeof el.closest === 'function' && el.closest('.canvas-node')) return true;
    return false;
  }

  /* 這個檔案是不是「目前這面牆上本來就有」的項目。
     攤平模式下右欄是整棵子樹的檔案，子資料夾的檔案也在牆上 —— 這種情況
     **不該**跳去它所在的子資料夾，否則使用者在攤平的大牆上捲很久之後點一張卡，
     畫面會立刻換成那個子資料夾的牆、捲動位置全丟（2026-08-06 使用者回報）。 */
  isInCurrentWall(file) {
    if (!this.plugin.state.flattenFolders) return false;
    if (this._searchQ) return false;                       // 搜尋牆有自己的來源清單
    const base = this.path || '';
    // 根目錄（base 為空）攤平＝整個 vault 都在牆上
    if (base && !file.path.startsWith(base + '/')) return false;
    // 攤平時 notesInDeep 會跳過隱藏子資料夾 → 那些檔案並不在牆上
    if (this.plugin.isHiddenPath(file.path)) return false;
    return true;
  }

  syncToFile(file) {
    if (this.drag) return;                        // 拖曳進行中 → 不重繪，避免中斷拖曳
    // 手機排序拖曳中 → 先記下最後一個要定位的檔案，放開後再做（見 endTreeReorder）
    if (this._treeReordering) {
      this._reorderDeferred = Object.assign(this._reorderDeferred || {}, { file });
      return;
    }
    if (this.plugin.state.leftMode === 'tag') return;   // 標籤模式不做資料夾定位
    if (!(file instanceof TFile)) return;
    const curFolder = file.parent && file.parent.path !== '/' ? file.parent.path : '';
    // 同一面牆＝同資料夾，或攤平模式下這個檔案本來就在牆上
    const sameWall = curFolder === this.path || this.isInCurrentWall(file);
    if (sameWall && this.activePath === file.path) return;  // 無變化不重繪
    // 同一面牆內換檔 → 只更新 active 卡片，不整頁重畫（避免 PDF 縮圖等重載）
    if (sameWall) {
      /* 同一面牆換檔：牆不重畫，但目標卡仍可能在虛擬牆的掛載視窗之外
         → scrollToPath 掛上之後還要再校正一次（與跨資料夾分支同一套收工條件）。 */
      this.setActiveCard(file.path);
      this.settleScroll(() => {
        for (const el of this.cardElsFor(file.path)) el.addClass('gn-card-active');
        return this.anchorActiveCard(file.path);
      });
      return;
    }
    const parent = file.parent;
    const folderPath = parent && parent.path !== '/' ? parent.path : '';
    const expanded = new Set(this.plugin.state.expandedFolders || []);
    let acc = '';
    for (const seg of (folderPath ? folderPath.split('/') : [])) {
      acc = acc ? acc + '/' + seg : seg;
      expanded.add(acc);
    }
    this.plugin.state.expandedFolders = [...expanded];
    this.activePath = file.path;
    this.path = folderPath;
    this.plugin.state.lastPath = folderPath;
    this.plugin.saveState();
    // 延後整頁重畫到下一個 frame：讓筆記先開起來，不被畫廊重畫卡在同一條執行緒
    if (this._syncRaf) cancelAnimationFrame(this._syncRaf);
    this._syncRaf = requestAnimationFrame(() => {
      this._syncRaf = 0;
      /* ⚠️ 看不見就**不要建牆**（2026-08-11）。畫廊開在左側欄，手機讀筆記時抽屜是關的
         → contentEl 寬度 0。此時 render() 仍會跑完，但：
             · MasonryLayout / VirtualWall 都是 `if (!W) return`（virtual.js:127）
               → _pack() 沒跑 → top[] 全 0、grid 沒有高度 → 這面牆等於沒有排版
             · 之後 onResize 看到 _needsRender 是 false，不會重畫 → 壞牆一直留著
         本檔案的 refreshViews() 早就有這道判斷（clientWidth > 0 才 render，否則記旗標），
         syncToFile 卻是無條件 render —— 這就是「跨資料夾切換的第一個不會跳」的成因：
         跨資料夾要重畫（牆壞掉），同資料夾不重畫（牆是好的）所以又正常。 */
      if (!this.contentEl || !this.contentEl.clientWidth) {
        this._needsRender = true;          // 顯示時由 onResize 重畫（此時量得到寬度）
        this._pendingAnchor = file.path;   // 畫完再定位
        return;
      }
      this.render();
      const sel = this.contentEl.querySelector('.gn-tsel');
      // 排在「還原捲動位置」之後一幀執行，否則捲動位置會被還原值覆蓋回去
      if (sel) requestAnimationFrame(() => {
        sel.scrollIntoView({ block: 'nearest' });
        this.saveTreeScroll();   // 同步定位造成的捲動也要記下來
      });
      /* 跨資料夾定位（2026-07-20）：右欄卡片牆也要捲到 active 卡片。
         若該筆記在分批渲染的第一批之外，卡片還沒建出來 → 以前用固定 400ms 再試一次猜，
         現在改成「卡片出現了就定位」（內容長高才會再試，見 settleScroll）。 */
      this.setActiveCard(file.path);
      /* 內容還在長高（圖片、內文預覽陸續載入）→ 卡片會位移，要一路校正到穩定。
         ⚠️ 收工條件是 anchorActiveCard() 回 true（「不用再捲了」），
            不是「卡片已經存在」—— 後者會在內容定案前就停手，見該方法的說明。
         settleScroll 本身有 3 秒上限，而且使用者一動捲軸就停，不會跟人搶。 */
      this.settleScroll(() => {
        for (const el of this.cardElsFor(file.path)) el.addClass('gn-card-active');
        return this.anchorActiveCard(file.path);
      });
    });
  }

  // 一則筆記可能同時出現在連結牆的兩區（互相引用），所以一個 path 對到「多張」卡片
  cardElsFor(path) {
    const v = this._cardEls && this._cardEls.get(path);
    return v || [];
  }

  // 只更新「目前開啟」的卡片外框，不重畫整牆
  /* 把卡片捲進視窗。回傳「**這次已經不需要再動**」——呼叫端用它當收工條件。

     ⚠️ 不要用 el.scrollIntoView()：大資料夾裡目標卡根本不在 DOM
        （分批渲染還沒畫到那批／虛擬牆在掛載視窗外），拿不到元素就靜靜地什麼都不做。
     ⚠️ 也不能「卡片一出現就收工」（2026-08-11 二修）：scrollToPath() 會立刻把卡片掛上，
        於是校正迴圈第一個 tick 就判定成功而停手；但那時圖片還沒載入、高度仍在收斂，
        之後卡片位移就沒人再修 → 症狀是「跨資料夾時**有時候**定位不準」。
        所以收工條件改成「位置已經穩定」，不是「元素已經存在」。
     語意比照 scrollIntoView({ block: 'nearest' })：已完整在視窗內就不動。 */
  anchorActiveCard(path) {
    const main = this._main;
    if (!main || !main.isConnected) return true;   // 沒有牆可捲 → 沒事可做，讓呼叫端收工
    /* ⚠️⚠️ 畫廊開在**左側欄**（getLeftLeaf）。手機讀筆記時抽屜是關的、桌機側欄也可能收起
       → 整個 view 是 display:none：clientHeight 與 getBoundingClientRect() 全是 0、
         scrollTop 設了不會動、瀑布流連寬度都量不到（top[] 是垃圾）。
       這時候「嘗試捲動」不只無效，還會讓 settleScroll 以為在正常運作而空轉到逾時。
       改成記下來，等 onResize（Obsidian 在 leaf 顯示／改變尺寸時呼叫）再補做。
       —— 本檔案早就有同型機制（_needsRender），只是定位一直沒接上，
          症狀就是「到得了資料夾、到不了筆記」，而且側欄開著時又正常 → 看起來像時好時壞。 */
    if (!main.clientHeight || !this.contentEl || !this.contentEl.clientWidth) {
      this._pendingAnchor = path;
      return true;   // 讓呼叫端收工，不要空轉
    }
    const PAD = 12;
    const el = this.cardElsFor(path)[0];

    if (el && el.isConnected) {
      const er = el.getBoundingClientRect();
      const mr = main.getBoundingClientRect();
      if (er.height === 0) return false;           // 還沒有版面（圖片未定案）→ 下一輪再說
      if (er.top >= mr.top + PAD && er.bottom <= mr.bottom - PAD) return true;   // 已在視窗內
      const delta = er.bottom > mr.bottom
        ? er.bottom - mr.bottom + PAD              // 在下方 → 貼底
        : er.top - mr.top - PAD;                   // 在上方 → 貼頂
      main.scrollTop += delta;
      /* 這次真的捲了 → 回 false，讓迴圈下一輪再確認一次。
         高度還在長的話位置會再偏，要等到「不用捲」才算穩定。 */
      return Math.abs(delta) <= 2;
    }

    // 卡片不在 DOM：① 虛擬牆用座標捲過去（未掛載也算得出來）② 分批渲染補畫到它出現
    for (const vw of (this._virtuals || [])) {
      if (vw.scrollToPath && vw.scrollToPath(path)) return false;   // 掛上了，下一輪再校正
    }
    for (const draw of (this._chunkDrawers || [])) {
      if (draw(path)) return false;
    }
    return false;   // 這面牆上沒有這則筆記（例如被標籤篩選擋掉）→ 交給 settleScroll 的逾時收尾
  }

  /* 標記「目前開啟」的卡片並捲到它。 */
  setActiveCard(path) {
    const prev = this.activePath;
    this.activePath = path;
    if (!this._cardEls) return;
    if (prev && prev !== path) { for (const e of this.cardElsFor(prev)) e.removeClass('gn-card-active'); }

    /* 先掐掉「還原捲動位置」的迴圈：它每次 grid 高度變動就把 scrollTop 拉回記憶值，
       不中止的話下面捲多少都會被拉回去（2026-08-11 的「到不了筆記」主因之一）。 */
    if (this._restoreStop) { try { this._restoreStop(); } catch (e) {} this._restoreStop = null; }

    for (const el of this.cardElsFor(path)) el.addClass('gn-card-active');
    this.anchorActiveCard(path);
  }

  folderAt(path) {
    if (!path) return this.app.vault.getRoot();
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFolder ? f : this.app.vault.getRoot();
  }

  // 切到某個資料夾（根目錄列、最愛捷徑、麵包屑、右鍵「跳到資料夾」都走這裡）
  navigate(path) {
    this._pendingAnchor = null;   // 使用者自己選了資料夾 → 取消待辦的定位，別等一下亂跳
    this.path = path;
    this.plugin.state.lastPath = path;
    this._tagFilter = new Set();   // 換資料夾 → 清掉上一夾的標籤篩選
    this.plugin.saveState();
    this.render();
    this.gotoCardsMobile();        // 手機：選完資料夾就滑到右邊的卡片欄
  }

  async openNote(file, newTab) {
    // 從畫廊開的筆記「不聚焦編輯器」（2026-07-18）：游標不落在第一行，
    // Live Preview 的首行嵌入圖片就不會展開成 ![[...]] 原始碼。
    // 作法：openFile 直接要求不聚焦（eState.focus:false），再於開檔後幾個時間點補 blur
    // （Obsidian 某些路徑會晚一步搶焦點）→ 不會像先前 120ms 單發那樣「閃一下」。
    if (this.plugin.state.openUnfocused === false) {   // 設定關閉 → 原生行為
      this.app.workspace.openLinkText(file.path, '', !!newTab);
      return;
    }
    try {
      const leaf = this.app.workspace.getLeaf(!!newTab);
      await leaf.openFile(file, { eState: { focus: false } });
    } catch (e) {
      this.app.workspace.openLinkText(file.path, '', !!newTab);   // 萬一 API 變動退回舊路
    }
    const blurNow = () => {
      try {
        const mv = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (mv && mv.editor && mv.editor.hasFocus && mv.editor.hasFocus()) mv.editor.blur();
      } catch (e) {}
    };
    blurNow();
    requestAnimationFrame(blurNow);
    window.setTimeout(blurNow, 60);
    window.setTimeout(blurNow, 160);
  }

  // （2026-07-20 移除）連結牆整套下架：outgoingMdFiles / incomingMdFiles / showLinks / renderLinksWall 一併移除。

  // 在資料夾內新建檔案（自動避開同名），建立後開啟。ext: md / canvas / base
  async newFile(folder, ext, content) {
    const dir = !folder || folder.path === '/' ? '' : folder.path + '/';
    let path = dir + t('Untitled') + '.' + ext;
    let n = 1;
    while (this.app.vault.getAbstractFileByPath(path)) { path = dir + t('Untitled') + ' ' + n + '.' + ext; n++; }
    try {
      const file = await this.app.vault.create(path, content || '');
      /* 這裡不自己 render()：vault 'create' 事件 → refreshViews() 的 150ms 去抖
         本來就會重畫這個 View，多打一次只是把整頁重建成本翻倍。 */
      this.openNote(file, false);
    } catch (e) {
      new Notice(t('Failed to create: {{msg}}', { msg: e && e.message ? e.message : e }));
    }
  }

  /* 桌機右鍵 + 手機長按 → 同一個選單。build(ctx) 需回傳未 show 的 Menu；
     **回傳 null 就不開選單**，用來讓「容器上的選單」對子元素讓路。

     ctx.target ＝ 事件落在哪個元素上（2026-08-18 加）。左欄空白處的選單需要它：
     列（.gn-tnode）自己的 handler 只 preventDefault、不 stopPropagation，事件會
     一路冒到容器 → 容器得自己認出「這下點在列上」並回傳 null，否則兩個選單一起開。
     手機長按傳的是 touchstart 當下抓下來的 target（不留整個 event 參照，
     500ms 後那個 event 早已 dispatch 完畢）。 */
  wireContextMenu(el, build) {
    // 回傳 true ＝ 真的開了選單。長按路徑靠這個決定要不要震動 / 攔 click
    const open = (x, y, ctx) => {
      const m = build(ctx || {});
      if (!m) return false;
      m.showAtPosition({ x, y });
      return true;
    };
    /* 「同一次手勢只開一次選單」（2026-11-24）。
       Android 的 WebView 長按本身就會送出 contextmenu（iOS 不會），而下面的長按計時器
       也會開選單 → 同一次長按疊出兩份選單。兩者誰先到不一定（Android 的長按門檻
       跟我們的 500ms 差不多），所以不是單純擋掉其中一邊，而是共用一個旗標：
         touching      ＝手指還按著（touchstart → touchend／touchcancel）
         gestureOpened ＝這次手勢已經開過選單了
       手指按著時收到 contextmenu：只要這次手勢還沒開過就由它開（順便停掉計時器），
       開過了就只 preventDefault。
       桌機右鍵、iPad 觸控板右鍵都沒有 touchstart（touching 是 false）→ 照舊直接開；
       iOS 長按沒有 contextmenu → 照舊只走計時器。兩者行為一行都沒變。 */
    let timer = null, sx = 0, sy = 0, touching = false, gestureOpened = false, touchEndAt = 0;
    // 手指剛放開的一小段時間也算同一次手勢：萬一 contextmenu 晚於 touchend 才到，仍擋得到
    const inTouch = () => touching || Date.now() - touchEndAt < 600;
    // 觸控開了選單之後的收尾：震動回饋＋攔掉放開時緊接的 click（避免同時觸發開啟/導覽）
    const afterTouchOpen = () => {
      gestureOpened = true;
      if (navigator.vibrate) { try { navigator.vibrate(15); } catch (er) {} }
      const kill = (ev) => { ev.stopPropagation(); ev.preventDefault(); el.removeEventListener('click', kill, true); };
      el.addEventListener('click', kill, true);
      setTimeout(() => el.removeEventListener('click', kill, true), 700);
    };
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!inTouch()) { open(e.clientX, e.clientY, e); return; }  // 滑鼠／觸控板右鍵：照舊
      if (gestureOpened) return;                                  // 計時器已經開過 → 只擋原生選單
      if (timer) { clearTimeout(timer); timer = null; }
      if (open(e.clientX, e.clientY, e)) afterTouchOpen();
    });
    // 手機長按（自製計時器；移動超過門檻或放開即取消）
    el.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      touching = true;
      gestureOpened = false;
      const t = e.touches[0]; sx = t.clientX; sy = t.clientY;
      const tgt = e.target;   // 先抓下來：計時器觸發時才讀 e 已經太晚
      timer = setTimeout(() => {
        timer = null;
        if (gestureOpened) return;   // Android：contextmenu 已經先開過了
        /* ⚠️ 先開選單、再決定震不震（2026-08-18 改）。
           以前是無條件震動 → 容器與子元素各綁一份時（左欄的空白選單 vs 列的選單），
           在列上長按會冒泡觸發兩份計時器，震兩下、還多掛一個攔 click 的 listener
           把下一次點擊吃掉。讓路的那一份 build() 回 null，就該完全不作聲。 */
        if (!open(sx, sy, { target: tgt, touch: true })) return;
        afterTouchOpen();
      }, 500);
    }, { passive: true });
    const cancel = (e) => {
      if (!timer) return;
      if (e && e.touches && e.touches[0]) {
        const t = e.touches[0];
        if (Math.abs(t.clientX - sx) < 10 && Math.abs(t.clientY - sy) < 10) return;   // 幾乎沒移動 → 不取消
      }
      clearTimeout(timer); timer = null;
    };
    el.addEventListener('touchmove', cancel, { passive: true });
    // 放開／被取消 → 手勢結束（gestureOpened 留到下一次 touchstart 才清；見上方 inTouch）
    const endTouch = () => { touching = false; touchEndAt = Date.now(); if (timer) { clearTimeout(timer); timer = null; } };
    el.addEventListener('touchend', endTouch, { passive: true });
    el.addEventListener('touchcancel', endTouch, { passive: true });
  }

  // 新建檔案選單（資料夾 / md / Canvas / Base）
  // 目前資料夾（含攤平時的子孫）裡出現過的標籤 → [{ tag, n }]，依筆數多到少排序
  // 只取「筆記自己寫的標籤」（不展開祖先層級），膠囊才不會爆量
  /* 本夾標籤統計。一次 render 至少被叫兩次（標籤 dock、「更多」面板），
     攤平模式下每次都要遞迴整棵子樹 + 對每則 md 讀 metadata cache。
     → 以「資料夾 + 攤平 + 隱藏清單 + 標籤世代」為 key 快取。 */
  folderTags() {
    if (this.plugin.state.leftMode === 'tag') return [];   // 標籤模式本身就在看標籤，不重複
    const folder = this.folderAt(this.path);
    if (!folder) return [];
    const flatten = !!this.plugin.state.flattenFolders;
    const hidden = this.plugin.state.hiddenFolders || [];
    const key = (folder.path || '/') + '|' + (flatten ? 1 : 0) + '|' + (this.showHidden ? 1 : 0) + '|' + hidden.join(',');
    const gen = this._tagGen || 0;
    const c = this._folderTagsCache;
    if (c && c.key === key && c.gen === gen) return c.value;
    const items = flatten
      ? notesInDeep(this.app, folder, new Set(this.plugin.state.hiddenFolders || []))
      : notesIn(this.app, folder);
    const count = new Map();
    for (const it of items) {
      if (it.ext !== 'md') continue;
      for (const t of tagsOf(this.app.metadataCache.getFileCache(it.file))) {
        const clean = String(t).replace(/^#/, '');
        count.set(clean, (count.get(clean) || 0) + 1);
      }
    }
    const value = [...count.entries()]
      .map(([tag, n]) => ({ tag, n }))
      .sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));
    this._folderTagsCache = { key, gen, value };
    return value;
  }

  // 這則筆記有沒有命中目前的標籤篩選（多選＝OR：任一個中就算）
  matchTagFilter(file) {
    if (!this._tagFilter || !this._tagFilter.size) return true;
    const tags = tagsOf(this.app.metadataCache.getFileCache(file))
      .map((t) => String(t).replace(/^#/, ''));
    for (const want of this._tagFilter) {
      // 命中本身或其子標籤（選 #design 也會撈到 #design/font）
      if (tags.some((t) => t === want || t.startsWith(want + '/'))) return true;
    }
    return false;
  }

  /* 把卡片圓角寫成 .gn-root 上的 CSS 變數（滑桿與每次重畫都會呼叫）。
     ⚠️ 沒設定過就**移除變數**，不要寫死 10px —— CSS 那邊是用 var(--gn-card-radius, 10px)
        取預設值，變數存在（即使是 10px）會讓「預設」與「使用者剛好選 10」在 DOM 上
        分不出來，日後想改預設值就得同時改兩個地方。 */
  applyCardRadius() {
    const root = this.contentEl;   // .gn-root 就是 contentEl
    if (!root) return;
    const v = this.plugin.state.cardRadius;
    if (Number.isFinite(v)) root.style.setProperty('--gn-card-radius', v + 'px');
    else root.style.removeProperty('--gn-card-radius');
  }

  // 工具列的「⋯ 更多」面板：排序 / 卡片大小（真滑桿）/ 圓角 / 攤平 / 重新整理
  // 用自訂浮動面板而不是 Obsidian 的 Menu —— Menu 只吃「選項列」，塞不進滑桿，
  // 而且會被迫再開一層子選單。這裡全部攤平成單層。
  openMorePopover(anchor) {
    if (this._morePop) { this.closeMorePopover(); return; }   // 再點一次＝收起（走同一條路徑，才會一併清事件）
    this.closeListPopover();   // 浮層互斥：同時開兩個會有兩顆錨點都亮著
    const state = this.plugin.state;
    const doc = anchor.ownerDocument;   // 開在按鈕所在的視窗，見 placePopover
    const pop = doc.body.createDiv('gn-more-pop');
    this._morePop = pop;
    /* 選單開著時錨點鈕維持 hover 樣式。has-active-menu 是 **Obsidian 原生**就有的 class，
       語意正是「這顆鈕的選單正開著」，主題（Velocity 等）本來就把它跟 :hover / :active
       寫在同一條規則裡 → 有支援的主題直接吃到，沒支援的由 gallery.css 的保底規則接手。 */
    this._moreAnchor = anchor;
    this.markAnchorOpen(anchor, true);


    /* （2026-08-11 移除）排序清單。桌機 08-10 就改成工具列的排序鈕（圖示直接反映
       目前排序、點開走統一的 openListPopover），這次手機也換成同一顆
       → 這裡再留一份就是兩個入口、兩套會不同步的 UI。 */

    /* （2026-08-11 移除）本夾標籤膠囊。手機的牆內表頭已跟桌機一樣有標籤鈕，
       點開是表頭下方的內嵌標籤列（.gn-tagbar）—— 同一個功能、更貼近作用範圍，
       而且這段膠囊在標籤多時會換行成好幾列，是「更多」面板最長的一塊。 */

    /* ── 手機：卡片欄數 1/2/3（2026-07-19 從設定頁移入；選了即時重畫） ──
         編輯風索引卡固定 2 欄 → 該模式下不顯示此區，免得點了沒反應。 */
    if (document.body.classList.contains('is-mobile') && this.effectiveLayout() !== 'editorial') {
      pop.createDiv('gn-more-label').setText(t('Mobile columns'));
      for (const n of [1, 2, 3]) {
        const row = pop.createDiv('gn-more-row');
        // ⚠️ 一定要寫字面值 key（2026-11-24 修）：以前組字串成 '2 columns'，字典裡沒有 → 中文介面顯示英文
        row.createSpan('gn-more-text').setText(n === 1 ? t('1 column') : t('{{n}} columns', { n }));
        const mark = row.createSpan('gn-more-check');
        if ((state.mobileCols || 2) === n) setIcon(mark, 'check');
        row.onclick = () => {
          state.mobileCols = n;
          this.plugin.saveState();
          this.closeMorePopover();
          this.render();   // 欄數變了 → 整面重畫（含單欄豁免 class 更新）
        };
      }
      pop.createDiv('gn-more-sep');
    }

    /* ── 圖片卡版面（2026-08-10 從設定頁移入）──
       有封面的卡片，標題與日期怎麼擺。兩個平台都有：手機也吃得到這個版面差異
       （editorial 在手機是固定 2 欄），設定頁那份已移除，這裡是唯一入口。 */
    pop.createDiv('gn-more-label').setText(t('Image card layout'));
    const curLayout = GN_LAYOUTS.includes(state.imageCardLayout) ? state.imageCardLayout : 'overlay';
    /* ⚠️ 左邊的 key（overlay / stacked / editorial）是**存進 data.json 的值**，
       不能改 —— 改了既有使用者的設定會失效。這裡只換顯示名稱：
       用場景命名取代描述式的長句（2026-08-10 使用者定名）。
         Photo   ＝ 文字疊在圖上，整面看起來就是一牆照片
         Museum  ＝ 圖在上、說明在下，像展品旁的標示牌
         Editor  ＝ 小縮圖＋大日期的索引卡，文字為主 */
    const LAYOUTS = [
      ['overlay', 'image', 'Photo'],        // 一張照片本身
      ['stacked', 'frame', 'Museum'],       // 畫框：作品 + 下方標示牌
      ['editorial', 'type', 'Editor'],      // 字體 T：文字為主
    ];
    for (const [key, icon, label] of LAYOUTS) {
      const row = pop.createDiv('gn-more-row');
      row.toggleClass('gn-more-row-on', key === curLayout);
      setIcon(row.createSpan('gn-more-icon'), icon);
      row.createSpan('gn-more-text').setText(t(label));
      const mark = row.createSpan('gn-more-check');
      if (key === curLayout) setIcon(mark, 'check');
      row.onclick = () => {
        state.imageCardLayout = key;
        this.plugin.saveState();
        this.closeMorePopover();
        // 版面會改卡片結構與欄寬下限 → 整頁重畫（卡片大小滑桿的檔位也要跟著重算）
        this.render();
      };
    }
    pop.createDiv('gn-more-sep');

    /* ── 卡片大小：**吸附式**滑桿（2026-08-10 改）──
       手機不顯示（手機是固定欄數，用上面的「手機的卡片欄數」）。

       這個值不是卡片寬度，是**最小欄寬**；實際欄數是
         cols = max(1, floor((W + gap) / (minCol + gap)))
       欄數是整數，所以「連續的 minCol」裡有大量值算出同一個結果。
       舊版是 120–300 step 10 ＝ 19 格，但在 1000px 寬的右欄下只有 5 種真實結果
       —— 190→230 拖了完全沒反應，到 240 才突然跳一次。

       改法：先算出「每個欄數的第一個 minCol」當作檔位，滑桿的 value 變成**索引**，
       每一格都真的會改變畫面。保留 minCol 機制的好處（視窗變窄自動減欄）。 */
    if (!document.body.classList.contains('is-mobile')) {
      // 編輯風索引卡有欄寬下限（縮圖 94 + 內距塞不下更窄）→ 起點跟著提高
      const zMin = this.effectiveLayout() === 'editorial' ? GN_EDITORIAL_MIN_COL : 120;
      const GAP = 16;   // 與 makeGrid 建 MasonryLayout 時的 gap 一致
      /* 量「卡片牆容器」的寬度，不是 .gn-main —— MasonryLayout 量的就是 .gn-grid，
         用 .gn-main 會多算它的左右 padding，算出來的斷點會偏掉一格。 */
      const grid = this._main && this._main.querySelector('.gn-grid');
      const W = (grid && grid.clientWidth) || (this._main ? this._main.clientWidth - 30 : 800);
      const colsAt = (v) => Math.max(1, Math.floor((W + GAP) / (v + GAP)));

      const steps = [];
      let lastCols = -1;
      for (let v = zMin; v <= 300; v++) {
        const c = colsAt(v);
        if (c !== lastCols) { steps.push(v); lastCols = c; }
      }

      const label = pop.createDiv('gn-more-label');
      label.setText(t('Card size'));
      const info = label.createSpan('gn-more-hint');   // 欄數即時回饋

      const cur = Math.max(zMin, state.cardWidth || 120);
      // 目前值落在哪一格：取最接近的檔位（換版面／換視窗寬後舊值不一定剛好等於某個檔位）
      let idx = 0, best = Infinity;
      steps.forEach((v, i) => { const d = Math.abs(v - cur); if (d < best) { best = d; idx = i; } });

      // 顯示欄數（帶單位），不顯示像素 —— 使用者關心的是「排幾欄」，不是最小欄寬那個內部值
      const showInfo = (v) => info.setText(t('{{n}} columns', { n: colsAt(v) }));
      showInfo(steps[idx]);

      const zoom = pop.createEl('input', { type: 'range' });
      zoom.addClass('gn-zoom');
      // ⚠️ value 是**索引**不是像素值：step 1，每格保證換一個欄數
      zoom.min = '0'; zoom.max = String(Math.max(0, steps.length - 1)); zoom.step = '1';
      zoom.value = String(idx);
      if (steps.length < 2) zoom.disabled = true;   // 視窗太窄，只有一種排法
      zoom.oninput = () => {
        const v = steps[Number(zoom.value)] || zMin;
        state.cardWidth = v;
        showInfo(v);
        /* 改卡片大小**不會重建卡片**（只是 MasonryLayout 重寫 left/top/width），
           所以吃不到卡片的進場動畫。改成「拖曳期間讓位移補間」——
           ⚠️ 只在拖曳的這幾百毫秒內開啟：left/top 是版面屬性，常駐 transition 的話
              每次圖片載入完重排都會補間一次，幾百張卡片同時動會掉幀。
              停止輸入 260ms 後就拆掉（比 transition 的 200ms 長一點，確保收完）。 */
        if (this.motionOk()) {
          for (const g of (this._main ? this._main.querySelectorAll('.gn-grid') : [])) g.addClass('gn-wall-resizing');
          clearTimeout(this._resizeAnimT);
          this._resizeAnimT = setTimeout(() => {
            if (!this._main) return;
            for (const g of this._main.querySelectorAll('.gn-grid')) g.removeClass('gn-wall-resizing');
            /* 收尾再全量重排一次（保險）：拖曳期間若有圖片正好載入完，
               它的高度可能是在舊欄寬下量到的。停手後重算一次，版面一定收斂。 */
            for (const m of (this._masonries || [])) m.scheduleLayout();
            for (const vw of (this._virtuals || [])) vw.relayout();
          }, 260);
        }
        for (const m of (this._masonries || [])) m.setMinCol(v);   // 各區瀑布流即時重排
        /* ⚠️ 虛擬化模式（>300 張）**一定要一起通知 VirtualWall**。
           renderVirtual() 會把該區的 masonry destroy 並從 _masonries 移除，
           所以大資料夾裡上面那一行是在空陣列上跑 —— 漏掉這行的話滑桿只會存值，
           畫面要等下一次整面重畫（切資料夾／按重新整理）才生效。 */
        for (const vw of (this._virtuals || [])) vw.setMinCol(v);
        this.plugin.saveState();
      };
    }

    /* ── 卡片圓角滑桿（2026-08-11）──
       與「卡片大小」不同，這條**兩個平台都給**：手機一樣看得到卡片，
       而且圓角不影響版面（不像欄寬，手機是固定欄數所以那條才桌機限定）。

       0–10px：**上限就是現行預設值**，所以滑桿只往「更方」的方向調，不會比現在更圓。
       做法是寫一個 CSS 變數到 .gn-root，卡片本體／滿版圖／檔型封面三者都吃它
       （見 gallery.css 的 .gn-card）。
       ⚠️ 不呼叫 render()／relayout()：border-radius **不影響版面**，
          改變數就即時重繪，重建卡片只會讓拖曳時閃爍又掉幀。 */
    {
      const RADIUS_DEF = 10;
      const label = pop.createDiv('gn-more-label');
      label.setText(t('Card corners'));
      const info = label.createSpan('gn-more-hint');

      const cur = Number.isFinite(state.cardRadius) ? state.cardRadius : RADIUS_DEF;
      const showInfo = (v) => info.setText(v + 'px');
      showInfo(cur);

      const rad = pop.createEl('input', { type: 'range' });
      rad.addClass('gn-zoom');   // 與卡片大小滑桿共用外觀
      rad.min = '0'; rad.max = String(RADIUS_DEF); rad.step = '1';
      rad.value = String(cur);
      rad.oninput = () => {
        const v = Number(rad.value);
        state.cardRadius = v;
        showInfo(v);
        this.applyCardRadius();
        this.plugin.saveState();
      };
    }

    pop.createDiv('gn-more-sep');

    /* （2026-08-11 移除）攤平開關列。手機的牆內表頭已跟桌機一樣有攤平鈕
       （見 renderNoteWall 的 .gn-head-acts），這裡再留一份就是兩個入口。 */

    /* ── 顯示隱藏的資料夾（2026-08-10 從工具列移入，2026-08-11 手機也跟上）──
       兩個平台都在這裡，工具列不再有眼睛鈕（見 renderInner 的說明）。
       沒有隱藏資料夾時整列不出現（不是 disabled）—— 面板裡的列不像工具列
       有「版位要固定」的問題，可以自由增減。 */
    if ((state.hiddenFolders || []).length) {
      const hidRow = pop.createDiv('gn-more-row');
      hidRow.toggleClass('gn-more-row-on', !!this.showHidden);
      const hIcon = hidRow.createSpan('gn-more-icon');
      setIcon(hIcon, this.showHidden ? 'eye' : 'eye-off');
      hidRow.createSpan('gn-more-text').setText(t('Show hidden folders'));
      const hMark = hidRow.createSpan('gn-more-check');
      if (this.showHidden) setIcon(hMark, 'check');
      hidRow.onclick = () => {
        this.showHidden = !this.showHidden;
        this.closeMorePopover();
        this.render();
      };
    }

    /* ── 同步定位（2026-07-19 從工具列移入）── */
    const syncRow = pop.createDiv('gn-more-row');
    const sIcon = syncRow.createSpan('gn-more-icon');
    setIcon(sIcon, 'crosshair');
    syncRow.createSpan('gn-more-text').setText(t('Follow active note'));
    const syncMark = syncRow.createSpan('gn-more-check');
    if (state.syncActive) setIcon(syncMark, 'check');
    syncRow.onclick = () => {
      state.syncActive = !state.syncActive;
      this.plugin.saveState();
      this.closeMorePopover();
      // 關閉時不用重畫：syncActive 只被 file-open 監聽器與本面板讀到，畫面上沒有任何依賴
      if (state.syncActive) this.syncToFile(this.app.workspace.getActiveFile());
    };

    /* ── 重新整理 ── */
    const refreshRow = pop.createDiv('gn-more-row');
    const rIcon = refreshRow.createSpan('gn-more-icon');
    setIcon(rIcon, 'refresh-cw');
    refreshRow.createSpan('gn-more-text').setText(t('Refresh'));
    refreshRow.onclick = () => { this.closeMorePopover(); this.render(); };

    // 定位與內容依序浮現（與標籤／清單浮層同一套；定位必須在內容填完後才做）
    this.placePopover(pop, anchor);
    this.staggerPopContent(pop, ':scope > *');
    // 鍵盤操作（2026-11-24，桌機限定）：滑桿保有自己的 ←／→，見 wirePopoverKeys
    if (!document.body.classList.contains('is-mobile')) {
      this.wirePopoverKeys(pop, anchor, () => this.closeMorePopover(), !!this._kbOpen);
    }

    // 點面板外／按 Esc → 關閉（拖滑桿時不會誤關，因為滑桿在面板內）
    const closer = (e) => {
      if (!this._morePop) return;
      if (this._morePop.contains(e.target) || anchor.contains(e.target)) return;
      this.closeMorePopover();
    };
    const esc = (e) => { if (e.key === 'Escape') this.closeMorePopover(); };
    this._moreCloser = closer; this._moreEsc = esc;
    setTimeout(() => {
      if (this._morePop !== pop) return;   // 還沒掛上就被關掉了
      doc.addEventListener('mousedown', closer);
      doc.addEventListener('keydown', esc);
    }, 0);
  }

  closeMorePopover() {
    const doc = this._morePop ? this._morePop.ownerDocument : document;
    if (this._moreCloser) { doc.removeEventListener('mousedown', this._moreCloser); this._moreCloser = null; }
    if (this._moreEsc) { doc.removeEventListener('keydown', this._moreEsc); this._moreEsc = null; }
    // ⚠️ 錨點可能已被 render 重建（class 隨舊 DOM 一起消失），但這裡照樣要清 ——
    //    否則整頁重畫時若剛好沿用同一顆元素，會留下永遠亮著的鈕。
    if (this._moreAnchor) { this.markAnchorOpen(this._moreAnchor, false); this._moreAnchor = null; }
    if (this._morePop) { this._morePop.remove(); this._morePop = null; }
  }

  /* 卡片區空白處右鍵 →「在此新建」（與工具列那顆＋同一個選單）。

     ⚠️ 一定要自己判斷「右鍵點到的是不是卡片」。
        卡片有自己的右鍵選單（wireContextMenu），而那裡只有 preventDefault、
        **沒有 stopPropagation** —— 不擋的話右鍵一張卡會同時跳出兩個選單。
        工具列與多選動作列同理，它們自己就有操作。

     ⚠️ 手機刻意不掛長按。長按已經被卡片的選單佔用，在容器上再掛一層就會
        變成兩個選單疊加（2026-07-31 踩過同型的坑）。
        手機請用工具列那顆＋，它本來就在。

     只在「資料夾檢視」啟用：搜尋結果與標籤檢視都沒有明確的「這裡」——
     folderAt() 在那兩種情況會回退到上次的資料夾或根目錄，
     建出來的檔案會跑到使用者沒預期的地方。 */
  wireMainCreateMenu(main) {
    main.addEventListener('contextmenu', (e) => {
      if (this._searchOn) return;
      if (this.plugin.state.leftMode === 'tag') return;
      const el = e.target;
      if (el && el.closest && el.closest('.gn-card, .gn-main-head, .gn-bar, .gn-selbar, .gn-dock, .gn-empty-actions')) return;
      const folder = this.folderAt(this.path);
      if (!folder) return;
      e.preventDefault();
      /* ⚠️ 手機不開（2026-11-24）。上面說「手機刻意不掛長按」，但 Android 的 WebView
         長按本身就會送 contextmenu，以前照樣在這裡開出選單 —— 實際行為跟註解不一致。
         preventDefault 照舊（以前開選單時也有擋原生選單），只是不再開我們的。 */
      if (document.body.classList.contains('is-mobile')) return;
      this.newFileMenu(folder, e);
    });
  }

  newFileMenu(folder, evt) {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle(t('Folder')).setIcon('folder-plus').onClick(() => this.newFolder(folder)));
    menu.addSeparator();
    menu.addItem((i) => i.setTitle(t('Note')).setIcon('file-text').onClick(() => this.newFile(folder, 'md', '')));
    menu.addItem((i) => i.setTitle(t('Canvas')).setIcon('layout-dashboard').onClick(() => this.newFile(folder, 'canvas', '{}')));
    menu.addItem((i) => i.setTitle(t('Base')).setIcon('database').onClick(() => this.newFile(folder, 'base', 'views:\n  - type: table\n    name: Table\n')));
    if (evt instanceof MouseEvent) menu.showAtMouseEvent(evt);
    else menu.showAtPosition({ x: 0, y: 0 });
  }

  /* 「在此新建」的按鈕版：共用的清單浮層（與排序、版面同一種外觀與行為）。
     兩個入口共用這一支（2026-11-21）：桌機是牆內表頭的按鈕、手機是底部工具列的按鈕。
     牆面空白處右鍵仍走上面的原生 Menu（newFileMenu）—— 那裡沒有錨點按鈕可以對齊，
     而且右鍵跳原生選單本來就是使用者的預期。 */
  openCreatePopover(anchor, folder) {
    if (!folder) return;
    this.openListPopover(anchor, [
      { icon: 'folder-plus', label: t('Folder'), onClick: () => this.newFolder(folder) },
      null,
      { icon: 'file-text', label: t('Note'), onClick: () => this.newFile(folder, 'md', '') },
      { icon: 'layout-dashboard', label: t('Canvas'), onClick: () => this.newFile(folder, 'canvas', '{}') },
      { icon: 'database', label: t('Base'), onClick: () => this.newFile(folder, 'base', 'views:\n  - type: table\n    name: Table\n') },
    ]);
  }

  // 新增資料夾（先問名稱）
  newFolder(parentFolder) {
    new InputModal(this.app, t('New folder'), '', async (name) => {
      const dir = !parentFolder || parentFolder.path === '/' ? '' : parentFolder.path + '/';
      /* 2026-11-24：使用者輸入的名稱要過一次 normalizePath（上架規範）——
         會收掉多餘的斜線、前後空白與不同平台的分隔符號，存在檢查與建立用的是同一個路徑。 */
      const path = normalizePath(dir + name);
      if (this.app.vault.getAbstractFileByPath(path)) { new Notice(t('A folder with that name already exists')); return; }
      try {
        await this.app.vault.createFolder(path);
        // 展開父層並選取新資料夾
        const expanded = new Set(this.plugin.state.expandedFolders || []);
        let acc = '';
        for (const seg of path.split('/').slice(0, -1)) { acc = acc ? acc + '/' + seg : seg; expanded.add(acc); }
        this.plugin.state.expandedFolders = [...expanded];
        this.path = path;
        this.plugin.state.lastPath = path;
        this.plugin.saveState();
        this.render();
      } catch (e) {
        new Notice(t('Failed to create folder: {{msg}}', { msg: e && e.message ? e.message : e }));
      }
    }).open();
  }

  // 實際執行改名（會自動更新所有 [[wiki-link]]，並沿用選取/展開狀態）
  async _commitFolderRename(folder, name) {
    name = (name || '').trim();
    if (!name || name === folder.name) { this.render(); return; }
    if (/[\\/:*?"<>|]/.test(name)) { new Notice(t('Name contains forbidden characters') + ' \\ / : * ? " < > |'); this.render(); return; }
    const parent = folder.parent && folder.parent.path !== '/' ? folder.parent.path + '/' : '';
    const newPath = parent + name;
    if (this.app.vault.getAbstractFileByPath(newPath)) { new Notice(t('A folder with that name already exists')); this.render(); return; }
    const oldPath = folder.path;
    /* 改名不重新排序（2026-08-18）：先把這一層目前的顯示順序抄下來。
       一定要在 renameFile 之前算 —— 之後 subFolders() 回的是新路徑，
       跟既有 savedOrder 對不上，抄到的順序就已經是錯的了。 */
    const frozen = this.currentFolderOrder(folder.parent);
    const remap = (p) => (p === oldPath || p.startsWith(oldPath + '/')) ? newPath + p.slice(oldPath.length) : p;
    try {
      await this.app.fileManager.renameFile(folder, newPath);
      /* ⚠️ 寫入時就換成新路徑，不要指望後面的 remap 幫忙。
         vault 的 rename 事件（見 plugin onload）也會呼叫 remapPathState，而它可能在
         上面這個 await 期間就跑完了 —— 那時 frozen.list 還沒寫進去，等於沒被 remap 到。
         事後才寫入一串舊路徑，orderFolders 全查不到 → 整層順序反而更亂。 */
      if (frozen) {
        const orders = Object.assign({}, this.plugin.state.folderOrder);
        orders[frozen.key] = frozen.list.map(remap);
        this.plugin.state.folderOrder = orders;
      }
      /* 這兩行對「畫廊自己觸發的改名」其實多半已由 rename 事件做完，是 no-op；
         留著是保險 —— 事件若因故沒到（版本差異、事件被吞），這裡仍能自己收尾。 */
      this.plugin.remapPathState(oldPath, newPath);
      this.remapViewPaths(oldPath, newPath);
      this.plugin.state.lastPath = this.path;
      this.plugin.saveState();
      this.render();
    } catch (e) {
      new Notice(t('Rename failed: {{msg}}', { msg: e && e.message ? e.message : e }));
      this.render();
    }
  }

  // macOS 風格：把資料夾名稱原地換成輸入框，Enter 確認、Esc 取消、失焦確認
  inlineRenameFolder(folder, nameEl) {
    if (!(folder instanceof TFolder) || folder.path === '/') { new Notice(t('Cannot rename this folder')); return; }
    if (!nameEl || nameEl._editing) return;
    nameEl._editing = true;
    const orig = folder.name;
    const input = nameEl.doc.createElement('input');
    input.type = 'text';
    input.value = orig;
    input.addClass('gn-tname-input');
    nameEl.empty();
    nameEl.appendChild(input);
    // 輸入框上的互動不要觸發整列選取/展開
    ['click', 'dblclick', 'mousedown', 'pointerdown'].forEach((ev) =>
      input.addEventListener(ev, (e) => e.stopPropagation()));
    let done = false;
    const finish = (commit) => {
      if (done) return; done = true;
      const val = input.value;
      if (commit && val.trim() && val.trim() !== orig) {
        this._commitFolderRename(folder, val);   // render() 會整棵樹重畫
      } else {
        nameEl._editing = false;
        nameEl.setText(orig);                    // 取消：復原名稱
      }
    };
    /* 桌機鍵盤（2026-11-24）：用 Enter／Esc 結束改名、而輸入框被拿掉（取消或名稱沒變）時，
       焦點會掉到 body → 還給這一列，鍵盤使用者才能繼續用方向鍵。
       有真的改名的話輸入框會留到整頁重畫，由 renderInner 的 restoreTreeFocus 接手。
       只在按鍵路徑做：失焦提交（點了別的地方）不能把焦點搶回來。 */
    const backToRow = () => {
      if (input.isConnected || document.body.classList.contains('is-mobile')) return;
      const row = nameEl.closest(TREE_KB_SEL);
      if (row) row.focus({ preventScroll: true });
    };
    input.addEventListener('keydown', (e) => {
      if (isImeKey(e)) return;   // 組字中的 Enter／Esc 是給輸入法的
      if (e.key === 'Enter') { e.preventDefault(); finish(true); backToRow(); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); backToRow(); }
    });
    /* 失焦＝提交，但只限輸入框還在畫面上的時候（2026-09-30）。
       改名途中整棵樹被重畫（同步進檔、別台裝置的設定進來…）會把輸入框從 DOM 拔掉，
       Chromium 拔掉聚焦中的元素時可能補發一次 blur —— 不擋的話，打到一半的名字
       就這樣被當成新名稱送出去，連結也跟著改。 */
    input.addEventListener('blur', () => { if (input.isConnected) finish(true); });
    input.focus();
    input.select();
  }

  /* 手機兩欄 = 方案⑤「並排雙欄一起平移」（2026-07-15）：
     左欄 86% + 右欄 100% 並排在 overflow:hidden 的 split 裡，
     切換＝兩欄同步 translateX（CSS 依 .gn-split[data-pane] + --gn-shift 決定）。
     transform 免疫卡片重排（不像捲動會被吸回去）；平移的是固定大小的捲動容器，
     瀏覽器只光柵化可視區附近，加上 renderInChunks 初始只有 40 張卡 → 不會 lag。
     this._pane（'tree' | 'cards'）＝目前吸附在哪一欄。 */

  // 切換手機顯示的欄（就是改 .gn-split 的 data-pane，CSS 負責平移兩欄）
  setPane(pane) {
    this._pane = pane;
    const split = this._split;
    if (!split) return;
    split.dataset.pane = pane;
    // 保險：右欄若曾在寬度不對時排版（例如旋轉螢幕），顯示時重排一次
    if (pane === 'cards') requestAnimationFrame(() => this.relayoutWalls());
  }

  /* 手機：卡片牆表頭最左邊的「‹」＝回資料夾欄（2026-12-24 使用者要求）。
     往右滑本來就能回去，但畫面上沒有任何提示。標題文字一起可點，觸控範圍比較大。
     停在資料夾欄時，CSS 會把露在右側的這顆轉成「›」；那時的點擊由 main 的 capture click 接走。 */
  addPaneBack(head) {
    if (!document.body.classList.contains('is-mobile')) return;
    head.addClass('gn-head-has-back');
    const back = this.mkBarBtn(head, 'chevron-left', t('Back to folders'), { cls: 'gn-head-back' });
    head.prepend(back);
    const title = head.querySelector('.gn-bar-title-text');
    for (const el of [back, title]) if (el) el.onclick = (e) => { e.stopPropagation(); this.setPane('tree'); };
  }

  // 手機：點資料夾/標籤 → 滑到右邊卡片欄（帶過場動畫）
  gotoCardsMobile() {
    if (!document.body.classList.contains('is-mobile')) return;
    const split = this._split;
    // render() 剛重建 DOM 就改 data-pane 會「直接出現」在右欄（瀏覽器還沒畫過左欄位置）。
    // 先強制 reflow 把目前（左欄）位置定成過場起點，再切換 → 才有滑過去的動畫。
    if (split && split.dataset.pane !== 'cards') void split.offsetWidth;
    this.setPane('cards');
  }

  // 桌機才有「在 Finder 顯示」（行動裝置的 adapter 沒有 getFullPath）
  canReveal() {
    const a = this.app.vault.adapter;
    return !!(a && typeof a.getFullPath === 'function');
  }

  revealInSystem(file) {
    try {
      const full = this.app.vault.adapter.getFullPath(file.path);
      // app.showInFolder：Obsidian 內建（核心「在系統檔案總管顯示」用的同一支），免 require electron
      if (typeof this.app.showInFolder === 'function') this.app.showInFolder(file.path);
      else throw new Error('showInFolder unavailable');
    } catch (e) {
      new Notice(t('Cannot reveal in system explorer: {{msg}}', { msg: e && e.message ? e.message : e }));
    }
  }

  // 刪除（移到垃圾桶，依 Obsidian 設定），先跳確認框
  // 這則筆記引用的附件（非 md：圖片/PDF/影音…），且**沒有被其他筆記引用**（孤兒）。
  // 刪筆記時這些附件會變成沒人用的檔案 → 給使用者選擇一併移到垃圾桶。
  /* 「誰引用了這個附件」的完整索引（2026-11-24）。刪筆記時判斷附件是不是孤兒用。
     只看 resolvedLinks 不夠，會把還在用的圖當孤兒刪掉：
       • 本外掛自己認得的封面寫法 `cover: img/x.jpg`（frontmatter 純路徑，見 coverResolve）
         不是連結語法，Obsidian 不會放進 resolvedLinks。→ 另外掃每篇筆記的 frontmatter.cover。
       • Canvas：查過 Obsidian 1.15.1 的程式，Canvas 核心外掛啟用時會在
         metadataCache.linkUpdaters.canvas 註冊，並把 file 節點、群組背景、文字節點的連結
         送進 resolvedLinks，此時不必重掃；但 Canvas 核心外掛關閉時就完全沒有 →
         只有在沒有 linkUpdaters.canvas 時才自己讀 .canvas 檔。
     整份只建一次（O(全 vault)），之後每個附件都是 O(1) 查詢，不會每個附件重掃一次。
     uncertain = 有無法確定的情況（筆記還沒建好 metadata、canvas 讀不出來）→ 對話框預設不勾。 */
  async buildAttachmentRefIndex() {
    const app = this.app, mc = app.metadataCache;
    const back = buildBacklinkIndex(mc);
    let uncertain = false;
    const add = (tgt, src) => {
      if (!tgt || !src || tgt === src) return;
      let s = back.get(tgt);
      if (!s) { s = new Set(); back.set(tgt, s); }
      s.add(src);
    };
    // ① frontmatter.cover 純路徑。cover 不存在時 coverResolve 會退回內文第一張嵌入圖，
    //    那種已經在 resolvedLinks 裡，所以只處理「真的有寫 cover」的筆記。
    for (const f of app.vault.getMarkdownFiles()) {
      const cache = mc.getFileCache(f);
      if (!cache) { uncertain = true; continue; }     // 還沒索引完，不知道它引用了什麼
      const fm = cache.frontmatter;
      if (!fm || fm.cover == null) continue;
      try {
        const r = coverResolve(app, cache, f.path);
        if (r && r.file) add(r.file.path, f.path);
      } catch (e) { uncertain = true; }
    }
    // ② Canvas（僅在 metadataCache 沒涵蓋時）
    if (!(mc.linkUpdaters && mc.linkUpdaters.canvas)) {
      const resolve = (lp, from) => {
        const s = String(lp || '').split('#')[0].split('|')[0].trim();
        if (!s) return null;
        const direct = app.vault.getAbstractFileByPath(s);
        if (direct instanceof TFile) return direct;
        const f = mc.getFirstLinkpathDest(s, from);
        return f instanceof TFile ? f : null;
      };
      for (const cf of app.vault.getFiles()) {
        if (cf.extension !== 'canvas') continue;
        try {
          const raw = await app.vault.cachedRead(cf);
          if (!raw || !raw.trim()) continue;
          const data = JSON.parse(raw);
          for (const n of (data && Array.isArray(data.nodes) ? data.nodes : [])) {
            if (!n) continue;
            if (n.type === 'file' && n.file) { const f = resolve(n.file, cf.path); if (f) add(f.path, cf.path); }
            else if (n.type === 'group' && n.background) { const f = resolve(n.background, cf.path); if (f) add(f.path, cf.path); }
            else if (n.type === 'text' && n.text) {
              // 文字節點裡的 [[...]] / ![[...]] / ](path)
              const txt = String(n.text);
              for (const m of txt.matchAll(/\[\[([^\]]+)\]\]/g)) { const f = resolve(m[1], cf.path); if (f) add(f.path, cf.path); }
              for (const m of txt.matchAll(/\]\(([^)\s]+)\)/g)) {
                let p = m[1]; try { p = decodeURI(p); } catch (e) {}
                if (/^[a-z][a-z0-9+.-]*:/i.test(p)) continue;   // 外部網址
                const f = resolve(p, cf.path); if (f) add(f.path, cf.path);
              }
            }
          }
        } catch (e) { uncertain = true; }
      }
    }
    return { back, uncertain };
  }

  orphanAttachmentsOf(file, refs) {
    if (!(file instanceof TFile) || file.extension !== 'md') return [];
    const mc = this.app.metadataCache;
    const cache = mc.getFileCache(file);
    if (!cache) return [];
    const raws = [...(cache.embeds || []), ...(cache.links || [])];
    // 一次建表，取代迴圈內的全 vault 掃描；有傳 refs（含封面與 canvas 引用）就用它
    const back = refs ? refs.back : buildBacklinkIndex(mc);
    const seen = new Set();
    const out = [];
    for (const r of raws) {
      const lp = String(r.link || '').split('#')[0].split('|')[0].trim();
      if (!lp) continue;
      const f = mc.getFirstLinkpathDest(lp, file.path);
      if (!(f instanceof TFile) || f.extension === 'md' || seen.has(f.path)) continue;
      seen.add(f.path);
      let used = false;
      for (const src of (back.get(f.path) || [])) {
        if (src !== file.path) { used = true; break; }
      }
      if (!used) out.push(f);
    }
    return out;
  }

  // 批次版孤兒判定（2026-07-20）：一次刪多個筆記時，附件只要「所有引用它的筆記都在刪除清單內」
  // 就算孤兒——單筆版的 orphanAttachmentsOf 會把「被另一個也要刪的筆記引用」誤判成非孤兒。
  orphanAttachmentsOfMany(paths, refs) {
    const mc = this.app.metadataCache;
    // 一次建表，取代 candidate 迴圈內的全 vault 掃描；有傳 refs（含封面與 canvas 引用）就用它
    const back = refs ? refs.back : buildBacklinkIndex(mc);
    const delSet = new Set(paths);
    const candidates = new Set();   // 被刪筆記引用到的非 md 附件路徑
    const byPath = new Map();
    for (const p of paths) {
      const file = this.app.vault.getAbstractFileByPath(p);
      if (!(file instanceof TFile)) continue;
      const cache = mc.getFileCache(file);
      if (!cache) continue;
      for (const r of [...(cache.embeds || []), ...(cache.links || [])]) {
        const lp = String(r.link || '').split('#')[0].split('|')[0].trim();
        if (!lp) continue;
        const f = mc.getFirstLinkpathDest(lp, file.path);
        if (!(f instanceof TFile) || f.extension === 'md') continue;
        if (delSet.has(f.path)) continue;   // 附件自己也在刪除清單 → 主迴圈會處理，不重複
        candidates.add(f.path); byPath.set(f.path, f);
      }
    }
    const out = [];
    for (const ap of candidates) {
      let externalRef = false;
      for (const src of (back.get(ap) || [])) {
        if (delSet.has(src)) continue;                       // 被刪的來源不算引用
        externalRef = true; break;
      }
      if (!externalRef) out.push(byPath.get(ap));
    }
    return out;
  }

  /* 附件孤兒判定的共用流程（2026-11-24）：先用 resolvedLinks 粗篩，
     有候選才建完整索引（封面純路徑＋canvas）再篩一次——大多數刪除根本沒有附件，不必付全 vault 掃描。
     回傳 { orphans, uncertain }；uncertain 時對話框預設不勾，由使用者自己決定。 */
  async collectOrphans(pick) {
    const prelim = pick(null);
    if (!prelim.length) return { orphans: [], uncertain: false };
    try {
      const refs = await this.buildAttachmentRefIndex();
      return { orphans: pick(refs), uncertain: refs.uncertain };
    } catch (e) {
      return { orphans: prelim, uncertain: true };
    }
  }

  async confirmDelete(item) {
    const isFolder = item instanceof TFolder;
    const msg = isFolder
      ? t('Delete folder "{{name}}" and all its contents? (moves to trash)', { name: item.name })
      : t('Delete "{{name}}"? (moves to trash)', { name: item.name });
    const { orphans, uncertain } = isFolder
      ? { orphans: [], uncertain: false }
      : await this.collectOrphans((refs) => this.orphanAttachmentsOf(item, refs));
    const extra = orphans.length ? {
      label: t('Also delete {{n}} attachment(s) not referenced by any other note', { n: orphans.length })
        + (uncertain ? ' ' + t('(some references could not be verified)') : ''),
      items: orphans.map((f) => f.path),
      checked: !uncertain,
    } : null;
    new ConfirmModal(this.app, msg, async (withExtra) => {
      try {
        await this.app.fileManager.trashFile(item);
        let n = 0;
        if (withExtra) {
          for (const f of orphans) { try { await this.app.fileManager.trashFile(f); n++; } catch (e) {} }
        }
        new Notice(n
          ? t('Moved to trash: {{name}} (+{{n}} attachments)', { name: item.name, n })
          : t('Moved to trash: {{name}}', { name: item.name }));
        this.render();
      } catch (e) {
        new Notice(t('Delete failed: {{msg}}', { msg: e && e.message ? e.message : e }));
      }
    }, extra).open();
  }

  // 把元素設成「拖入即搬移到 targetPath」的落點
  wireMoveTarget(el, targetPath, cls) {
    el.addEventListener('dragover', (e) => {
      if (!this.drag || this.drag.kind === 'fav') return;   // 最愛排序不是搬移
      e.preventDefault();
      el.addClass(cls);
    });
    el.addEventListener('dragleave', () => el.removeClass(cls));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.removeClass(cls);
      const d = this.drag;
      if (!d) return;
      const target = this.folderAt(targetPath);
      if (!target) return;
      // 整批（卡片或資料夾）拖到這裡 → 一起搬，不能只搬被抓的那一個
      if (this.dropInto(target)) return;
      const item = this.app.vault.getAbstractFileByPath(d.path);
      if (item) this.moveItem(item, target);
    });
  }

  /* 路徑改變後，連 view 自己記著的路徑一起搬（state 的部分交給 plugin.remapPathState）。
     這些是 view 的暫態，不進 data.json，但漏掉一樣會壞：
       • this.path        ＝ 目前開著的資料夾。不換 → folderAt() 查不到而 fallback 回 root，
                            右欄突然變成整個 vault 的牆，左樹卻沒有任何一列是選取狀態。
       • selFolders       ＝ 多選中的資料夾。不換 → 批次移動時 getAbstractFileByPath 撲空，
                            靜默漏搬，提示卻只報實際搬成的數量，使用者不會發現少了。
       • folderSelAnchor  ＝ Shift 範圍選的錨點。不換 → indexOf 回 -1，Shift+點完全沒反應。
     ⚠️ this.path 用 '' 代表 root，跟 TFolder 的 '/' 是兩套；'' 不會命中 hit()，安全。 */
  remapViewPaths(oldPath, newPath) {
    if (!oldPath || !newPath || oldPath === newPath) return;
    const hit = (p) => typeof p === 'string' && (p === oldPath || p.startsWith(oldPath + '/'));
    const remap = (p) => (hit(p) ? newPath + p.slice(oldPath.length) : p);
    if (hit(this.path)) this.path = remap(this.path);
    if (this.selFolders && this.selFolders.size) this.selFolders = new Set([...this.selFolders].map(remap));
    if (hit(this.folderSelAnchor)) this.folderSelAnchor = remap(this.folderSelAnchor);
  }

  /* 算出某一層「目前畫面上的顯示順序」（路徑陣列），但**不寫入** state。
     給改名用：使用者要的是「改名不要讓資料夾跳位置」，可是沒拖拉過的層本來就是
     依名稱自動排的 —— 光 remap 路徑還不夠，改完名字照樣會依新名字跑掉。
     所以改名前先把當下順序抄下來，成功後寫進 folderOrder 定住。

     必須在 renameFile 之前呼叫：那時 folder.path 還是舊值，才對得上既有的 savedOrder。
     回傳 null ＝ 這層沒有順序可談（0 或 1 個子資料夾），不必寫入。 */
  currentFolderOrder(parentFolder) {
    if (!(parentFolder instanceof TFolder)) return null;
    const items = subFolders(parentFolder).map((sub) => ({ folder: sub, name: sub.name }));
    if (items.length < 2) return null;
    const key = parentFolder.path || '/';
    const saved = (this.plugin.state.folderOrder || {})[key];
    return { key, list: orderFolders(items, saved).map((it) => it.folder.path) };
  }

  /* 用 fileManager.renameFile 搬移：會自動更新所有 [[wiki-link]]。
     silent ＝ 批次模式：**可預期的略過**（已在此層／同名衝突／移進自己）都不出聲，
     由呼叫端用 reportBatchMove 彙總報一次。
     ⚠️ 真正的例外（catch 那條）不受 silent 影響 —— 那是使用者一定要知道的事。

     為什麼略過也要吃掉：從 P 底下選 5 個、又拖回 P，5 次都在「已經在這個資料夾了」
     早退 —— 沒吃掉就是 5 條 Notice 疊滿畫面，再加一條彙總共 6 條。
     回傳 true/false 讓批次端能算出成功與略過各幾個。 */
  async moveItem(item, targetFolder, silent) {
    // 防止把資料夾移進自己或自己的子孫
    if (item instanceof TFolder &&
        (targetFolder.path === item.path || targetFolder.path.startsWith(item.path + '/'))) {
      if (!silent) new Notice(t('Cannot move a folder into itself'));
      return false;
    }
    const dir = targetFolder.path === '/' ? '' : targetFolder.path + '/';
    const newPath = dir + item.name;
    if (newPath === item.path) { if (!silent) new Notice(t('Already in this folder')); return false; }
    if (this.app.vault.getAbstractFileByPath(newPath)) {
      if (!silent) new Notice(t('Target already has an item with the same name — move cancelled'));
      return false;
    }
    const oldPath = item.path;
    try {
      await this.app.fileManager.renameFile(item, newPath);
      /* 搬移一樣是換路徑 → 設定與 view 暫態都要跟著搬（2026-08-18 補）。
         在此之前搬一次資料夾，它的顏色、圖示、隱藏、最愛、排序、展開狀態與夾內卡片底色
         全部掉光；而且 this.path / lastPath 還停在舊路徑，folderAt() 查不到就 fallback
         回 root —— 右欄突然變成整個 vault 的牆，左樹卻沒有任何一列是選取的。
         多半已由 vault 的 rename 事件做完，這裡是保險（no-op 安全）。 */
      this.plugin.remapPathState(oldPath, newPath);
      this.remapViewPaths(oldPath, newPath);
      this.plugin.state.lastPath = this.path;
      this.plugin.saveState();
      if (!silent) new Notice(t('Moved to {{dest}}', { dest: targetFolder.path === '/' ? t('vault root') : targetFolder.path }));
      return true;
    } catch (e) {
      new Notice(t('Move failed: {{msg}}', { msg: e && e.message ? e.message : e }));
      return false;
    }
  }

  setFolderHidden(path, hide) {
    const before = (this.plugin.state.hiddenFolders || []).length;
    const set = new Set(this.plugin.state.hiddenFolders || []);
    if (hide) set.add(path); else set.delete(path);
    this.plugin.state.hiddenFolders = [...set];
    this.plugin.saveState();
    /* hiddenFolders 影響：左樹（隱藏列）＋卡片牆（攤平時排除）＋工具列眼睛鈕的「有無」。
       眼睛鈕只在 0 ↔ 非 0 的交界才出現/消失 → 只有那時才需要整頁重畫。 */
    const emptyChanged = (before === 0) !== (set.size === 0);
    if (emptyChanged) { this.render(); return; }
    this.refreshTree();
    this.rerenderMainKeepScroll();
  }

  /* 資料夾自訂圖示（2026-08-11）：name=null → 回到內建的開/合資料夾圖示。
     ⚠️ 方法名刻意不叫 setFolderIcon —— 模組層已經有一個同名函式
        setFolderIcon(el, open)（畫圖示用）。同名不會真的衝突（一個是 this.、
        一個是自由變數），但讀起來會以為是同一個東西。 */
  setFolderIconChoice(path, name) {
    const map = Object.assign({}, this.plugin.state.folderIcons);
    if (name) map[path] = name; else delete map[path];
    this.plugin.state.folderIcons = map;
    this.plugin.saveState();
    this.refreshTree();
  }

  /* 把圖示畫進樹列的圖示格：有自訂就用自訂的，否則用內建的開/合資料夾圖示。
     ⚠️ 要檢查圖示是否還存在。setIcon() 對不認得的名字是靜靜地什麼都不畫，
        使用者換 vault 或停用某個外掛後，舊設定就會變成一格空白且無從察覺 →
        退回內建圖示，至少看得到東西。 */
  applyFolderThumb(thumb, path, open) {
    const custom = (this.plugin.state.folderIcons || {})[path];
    if (custom && iconExists(custom)) {
      thumb.addClass('gn-tthumb-custom');
      setIconCached(thumb, custom);
    } else {
      setFolderIcon(thumb, open);
    }
  }

  setFolderColor(path, key) {
    const map = Object.assign({}, this.plugin.state.folderColors);
    if (key) map[path] = key; else delete map[path];   // key=null → 回到自動配色
    this.plugin.state.folderColors = map;
    this.plugin.saveState();
    this.refreshTree();
  }

  // 卡片底色（feature 1）：key=null → 清除
  setCardColor(path, key) {
    const map = Object.assign({}, this.plugin.state.cardColors);
    if (key) map[path] = key; else delete map[path];
    this.plugin.state.cardColors = map;
    this.plugin.saveState();
    // 就地更新那張卡片，不整頁重畫（改底色不影響高度，免重排）
    const els = this.cardElsFor(path);
    if (els.length) {
      const cp = key && CARD_PALETTE_BY_KEY[key];
      for (const el of els) {
        el.toggleClass('gn-card-colored', !!cp);
        if (cp) applyCardColor(el, cp);
        else { el.style.background = ''; el.style.removeProperty('--gn-card-tone'); el.style.removeProperty('--gn-card-ink'); }
      }
    } else {
      this.render();
    }
  }

  // 資料夾是否顯示內文（feature 2）：清單裡 = 不顯示
  toggleFolderPreview(path) {
    const set = new Set(this.plugin.state.noPreviewFolders || []);
    if (set.has(path)) set.delete(path); else set.add(path);
    this.plugin.state.noPreviewFolders = [...set];
    this.plugin.saveState();
    // noPreviewFolders 只被 renderNoteWall 與右鍵選單（現場建）讀到
    this.rerenderMainKeepScroll();
  }

  // 最愛捷徑（feature 3）
  isFavorite(type, path) {
    return (this.plugin.state.favorites || []).some((f) => f.type === type && f.path === path);
  }
  toggleFavorite(type, path) {
    const list = (this.plugin.state.favorites || []).slice();
    const idx = list.findIndex((f) => f.type === type && f.path === path);
    if (idx >= 0) list.splice(idx, 1); else list.push({ type, path });
    this.plugin.state.favorites = list;
    this.plugin.saveState();
    this.refreshTree();
  }

  // 渲染 ★ 最愛區（feature 3）
  renderFavorites(container) {
    const favs = (this.plugin.state.favorites || [])
      .map((f) => ({ f, af: this.app.vault.getAbstractFileByPath(f.path) }))
      .filter((x) => x.af);   // 已不存在的略過
    if (!favs.length) return;
    const collapsed = !!this.plugin.state.favCollapsed;
    const sec = container.createDiv('gn-fav-sec');
    if (collapsed) sec.addClass('gn-fav-collapsed');
    const head = sec.createDiv('gn-fav-head');
    /* 2026-07-31：原本是「箭頭一欄 + 星星一欄」，比下面的資料夾列多一欄，
       所以「最愛」的文字跟 vault 名對不齊。改用跟資料夾樹同一個圖示欄：
       平常顯示星星、hover 才換成箭頭，縮排就跟其他列一致了。
       整列本來就可點擊收合（head.onclick），箭頭只是視覺提示，藏起來不損失功能。 */
    const fav = makeIconSlot(head);
    setIcon(fav.thumb, 'star');
    setIcon(fav.caret, 'chevron-right');   // 展開狀態由 .gn-topen 轉 90°
    if (!collapsed) head.addClass('gn-topen');
    head.addClass('gn-thaskids');           // 讓 hover 換箭頭的規則生效
    head.createSpan('gn-fav-title').setText(t('Favorites'));
    head.createSpan('gn-fav-count').setText(String(favs.length));
    head.onclick = () => {
      this.plugin.state.favCollapsed = !this.plugin.state.favCollapsed;
      this.plugin.saveState();
      this.refreshTree();
    };
    if (collapsed) return;   // 收合：只留標題列
    for (const { f, af } of favs) {
      const row = sec.createDiv('gn-tnode gn-fav-row');
      row.style.setProperty('--gn-depth', '1');
      // 最愛是捷徑、不能展開 → 只用圖示欄的圖示
      const { thumb } = makeIconSlot(row);
      // 資料夾用和樹狀圖同一個自訂資料夾圖示（並加 folder class 一起藏）；筆記用 lucide file-text（保留）
      if (f.type === 'folder') { thumb.addClass('gn-tthumb-folder'); this.applyFolderThumb(thumb, af.path, false); }
      else setIconCached(thumb, 'file-text');
      row.createSpan('gn-tname').setText(af.basename || af.name);
      row.onclick = () => {
        if (f.type === 'folder') {
          this.plugin.state.leftMode = 'folder';
          this.navigate(f.path);
          this.gotoCardsMobile();
        } else {
          this.openNote(af, false);
          // 右欄強制定位到這個檔案（2026-07-19）：檔案已開啟時 file-open 不會再觸發、
          // syncToFile 遇「已 active」也會無動作返回 → 直接補 setActiveCard 捲到卡片。
          // 不受「同步定位」開關影響——點最愛＝明確的定位意圖。
          this.plugin.state.leftMode = 'folder';
          this.syncToFile(af);
          this.setActiveCard(af.path);   // 同牆已 active → 立刻捲到卡片
          /* 跨資料夾的情況不用在這裡補 400ms：syncToFile 內部重畫後自己會走
             settleScroll（卡片一出現就定位），不必再猜一個時間。 */
          this.gotoCardsMobile();
        }
      };
      this.wireContextMenu(row, () => {
        const menu = new Menu();
        menu.addItem((i) => i.setTitle(t('Remove from favorites')).setIcon('star-off')
          .onClick(() => this.toggleFavorite(f.type, f.path)));
        return menu;
      });

      // 拖曳排序（2026-07-18）：跟資料夾樹同一套視覺（上緣＝排前、下緣＝排後）。
      // f 就是 state.favorites 裡的項目參照 → indexOf 直接定位。
      row.setAttr('draggable', 'true');
      row.addEventListener('dragstart', (e) => {
        this.drag = { kind: 'fav', entry: f };
        row.addClass('gn-tdragging');
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      });
      row.addEventListener('dragend', () => {
        this.drag = null;
        row.removeClass('gn-tdragging');
        this.clearDropHints();
      });
      const clearFavHints = () => row.removeClass('gn-tbefore', 'gn-tafter');
      row.addEventListener('dragover', (e) => {
        const d = this.drag;
        if (!d || d.kind !== 'fav' || d.entry === f) return;   // 只接受最愛之間互排
        e.preventDefault();
        clearFavHints();
        const r = row.getBoundingClientRect();
        row.addClass(e.clientY - r.top < r.height / 2 ? 'gn-tbefore' : 'gn-tafter');
      });
      row.addEventListener('dragleave', clearFavHints);
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        const after = row.hasClass('gn-tafter');
        clearFavHints();
        const d = this.drag;
        if (!d || d.kind !== 'fav' || d.entry === f) return;
        const list = this.plugin.state.favorites || [];
        const from = list.indexOf(d.entry);
        if (from < 0) return;
        list.splice(from, 1);
        let to = list.indexOf(f);
        if (to < 0) { list.splice(from, 0, d.entry); return; }   // 防呆：目標不見了就放回原位
        if (after) to += 1;
        list.splice(to, 0, d.entry);
        this.plugin.saveState();
        this.refreshTree();
      });
    }
  }

  // 釘選卡片到頂部（feature 4）
  isPinned(path) { return (this.plugin.state.pinnedCards || []).includes(path); }
  togglePin(path) {
    const set = new Set(this.plugin.state.pinnedCards || []);
    if (set.has(path)) set.delete(path); else set.add(path);
    this.plugin.state.pinnedCards = [...set];
    this.plugin.saveState();
    // pinnedCards 只被 renderNoteWall（排序）與 makeCard（角標）讀到 → 右欄就夠
    this.rerenderMainKeepScroll();
  }

  async loadPreview(file, el) {
    const card = el.parentElement;   // el 可能被 remove()，先留著卡片本體給重排用
    try {
      const raw = await this.app.vault.cachedRead(file);
      // 搜尋模式：顯示「命中處的上下文片段」並高亮，而不是筆記開頭前 5 行
      if (this._searchQ) {
        const terms = gnHighlightTerms(this._searchQ);
        const text = gnSnippet(raw, terms, 140);
        if (text) gnHighlightInto(el, text, terms);
        else el.remove();
      } else {
        const text = extractPreview(raw, 5);
        if (text) el.setText(text);
        else el.remove();
      }
    } catch (e) {
      el.remove();
    }
    this.relayoutWalls(card);   // 預覽文字載入後高度變 → 只重排這張卡
  }

  // Canvas 縮圖：解析 .canvas JSON，取第一個圖片節點當封面

  // PDF 縮圖：用 Obsidian 內建 pdf.js 把第一頁渲染成圖當封面（失敗保留圖示）
  async loadPdfThumb(file, card, placeholder) {
    if (!card.isConnected) return;
    const cache = this.plugin._pdfThumbCache || (this.plugin._pdfThumbCache = new Map());
    const key = file.path + ':' + file.stat.mtime;
    const put = (dataUrl) => {
      const img = card.createEl('img');
      /* 記下第一頁的長寬比（key: 'pdf:<路徑>'）。
         以前完全不記，所以 PDF 卡永遠先以 180px 佔位、縮圖渲染完才撐開 →
         每次捲到都讓下方整批卡片跳位。記起來之後，第二次起就能先把高度佔對。
         ⚠️ 要在設定 src 之前掛，applyDim 的 load 監聽才接得到。 */
      this.applyDim(img, 'pdf:' + file.path);
      img.src = dataUrl;
      img.addClass('gn-pdf-thumb');
      card.appendChild(img);   // 滿版圖片
      card.addClass('gn-has-img');
      card.removeClass('gn-icon-cover');   // 換成真圖 → 文字改回疊圖模式
      if (placeholder) placeholder.remove();
      card._lateImg = false;   // 圖已入 DOM，之後由 img.complete 那關把守（見 cardSettled）
      this.relayoutWalls(card);
    };
    // 「不會有縮圖了」→ 解除延後量測（同 loadLinkPreview 的 dropLateFlag）
    const dropLateFlag = () => { if (card._lateImg) { card._lateImg = false; this.relayoutWalls(card); } };
    // 已渲染過（同檔同 mtime）→ 直接用快取，不重新解析
    if (cache.has(key)) { const d = cache.get(key); if (d) put(d); else dropLateFlag(); return; }
    /* 這裡**不再**檢查 window.pdfjsLib —— 改由 renderPdfFirstPage 呼叫 ensurePdfJs()
       主動把模組載進來（見該處說明）。以前擋在這裡的話，沒開過 PDF 的使用者
       整批 PDF 卡都不會有封面。 */
    /* 解析很吃記憶體（readBinary 整份 + pdfjs 解碼），一定要壓住併發：
       桌機 2、手機 1，與 thumbs.js 的縮圖佇列同一套哲學。 */
    const dataUrl = await this.plugin.pdfGate.run(key, () => this.renderPdfFirstPage(file, cache, key));
    // 被丟掉的會重排隊 → 保留 _lateImg（理由同 loadLinkPreview）
    if (dataUrl === GATE_DROPPED) { this.requeueLazy(card, '_pdfFile', file); return; }
    if (dataUrl && card.isConnected) put(dataUrl);
    else dropLateFlag();
  }

  /* 排隊中的延遲任務被 dropPending 丟掉 → 把卡片放回 IntersectionObserver。
     觸發當下 observer 回呼已經 unobserve 並把 _ogFile/_pdfFile 清成 null，
     不還原的話這張卡就再也不會被排進來（除非整面牆重畫）。
     卡片已經不在文件裡（自己換頁）→ 什麼都不用做，本來就不該再畫。 */
  requeueLazy(card, field, file) {
    if (!card || !card.isConnected || !this._ogObserver) return;
    card[field] = file;
    try { this._ogObserver.observe(card); } catch (e) {}
  }

  /** 實際解析 PDF 第一頁 → dataURL（受 pdfGate 併發管制，結果進 _pdfThumbCache） */
  async renderPdfFirstPage(file, cache, key) {
    const pdfjs = await this.plugin.ensurePdfJs();
    if (!pdfjs || !pdfjs.getDocument) return null;
    let doc = null;
    const PDF_THUMB_MAX = 60;   // 約 12–36 MB 上限（說明見下方 cache.set 處）
    const evict = () => {
      while (cache.size >= PDF_THUMB_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    };
    let readOk = false;   // 讀檔本身失敗（例如 iCloud 檔案還沒下載）是暫時性的，不記負記錄
    try {
      const buf = await this.app.vault.readBinary(file);
      readOk = true;
      doc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(2, 480 / base.width);          // 目標寬約 480px
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      const dataUrl = canvas.toDataURL('image/png');
      /* 快取供之後重畫直接用。
         ⚠️ 一定要設上限：存的是 480px 寬 PNG 的 base64 字串，每筆約 200–600 KB。
            這個 Map 掛在 plugin 上（不是 view），onClose / onunload 都不會清 ——
            瀏覽一個 200 個 PDF 的資料夾就是 50–120 MB 常駐字串，直到 Obsidian 重啟。
            Map 保有插入順序，取第一個 key 就是最舊的那筆（近似 LRU 的 FIFO）。 */
      evict();
      cache.set(key, dataUrl);
      return dataUrl;
    } catch (e) {
      /* 解析／渲染失敗 → 記一筆負記錄（值為 null，key 同樣是「路徑:修改時間」）（2026-11-24）。
         以前什麼都不記，壞掉或加密的 PDF 每次捲進畫面都重讀整份檔案再失敗一次；
         記下來之後 loadPdfThumb 開頭的 cache.has(key) 會命中、走 dropLateFlag()。
         檔案被修改（mtime 變）就是新的 key，會重試；重開 Obsidian 也會重試（只存在記憶體）。
         上面 pdfjs 本身載入失敗的 return null、以及 readBinary 失敗，刻意**不**記：那不是這個檔案的問題。 */
      if (readOk) { evict(); cache.set(key, null); }
      return null; /* 保留圖示 */
    }
    finally { try { if (doc) doc.destroy(); } catch (e) {} }
  }

  /* 用長寬比索引先佔好圖片高度，並在真的載入後回填 / 校正索引。
     沒有這一步的話：img 只有 width:100%、height:auto，載入前高度是 0，
     載入後才撐開 → 每張圖都改變卡片高度 → 每張圖都觸發一次 O(全部卡片) 的重排。
     圖片是陸續載入的，於是連續數十上百個 frame 都在跑滿版重排。
     key 用去掉查詢字串的資源路徑：getResourcePath() 會在尾巴加 ?mtime，
     去掉之後 vault 圖片與 og-cache 圖片都能得到穩定的鍵。 */
  /* 長寬比索引的 key：**vault 相對路徑**，不是資源網址。

     ⚠️ 這裡踩過一個很貴的坑，不要改回去。
        原本是拿 vault.getResourcePath() 回來的字串（去掉 ?mtime）當 key，
        長這樣：app://<隨機權杖>/<vault 絕對路徑>/…
        但那串十六進位前綴是 Obsidian 每次啟動向主行程要的隨機權杖
        （app.js：resourcePathPrefix = ipcRenderer.sendSync("file-url")）。

        後果：每重開一次 Obsidian，整份索引就全部對不上。
          • 卡片拿不到長寬比 → 不預留高度 → 初始高度 0
          • 圖片陸續載入後容器才長高 → **捲軸一開始很長、然後變短**
          • dims.json 每次啟動再累積一整份死 key（實測 898 筆幾乎全是廢的）

        檔案路徑跨工作階段穩定，才是正確的 key。 */
  dimKeyOf(it) {
    if (!it) return '';
    if (typeof it === 'string') return it;              // 已經是 key（例如 'og:筆記路徑'）
    return it.file ? it.file.path : '';
  }

  /* 「現在沒有封面、但之後會長出圖」的卡片，其圖片長寬比記在這個 key 底下：
       • PDF   → 'pdf:<路徑>'（第一頁縮圖，runtime 渲染完才記得起來）
       • 其他  → 'og:<路徑>'（外部連結的 og:image，下載完才記得起來）
     這類卡片以前一律被估成 180px，圖一進來高度就暴增（實測中位數 200px、
     最高 650px）→ 遠超過虛擬牆的 6px 容差 → 整面牆重排、下方卡片跳位。
     長寬比其實早就在索引裡了，只是估計函式沒查。 */
  lateDimKeyOf(it) {
    const p = this.dimKeyOf(it);
    if (!p) return '';
    return (it && it.ext === 'pdf' ? 'pdf:' : 'og:') + p;
  }

  /* 決定卡片圖片實際要載入哪一個檔案：縮圖優先，原圖是退路。
     ⚠️ 沒有縮圖時**不先塞原圖再替換**——那樣峰值記憶體跟完全沒做縮圖一樣
        （見 thumbs.js 設計說明 2）。寧可先留白，縮圖好了再填。 */
  setCardImage(img, it) {
    const thumbs = this.plugin.thumbs;
    const useOriginal = () => {
      this.applyDim(img, it);
      img.src = it.src;
    };
    /* 縮圖的來源檔（2026-11-16 起筆記封面也走縮圖）：
         • 圖片卡 → 卡片本身的檔案
         • 筆記卡 → 封面指向的 vault 圖檔（frontmatter cover／內文第一張圖）
           以前筆記卡一律直接載原圖：88px 寬的封面照樣把 2536px 的原圖整張解碼。
       外部網址的封面沒有檔案可縮 → null → 用原圖。
       （連結筆記的 og 預覽圖不走這裡，見 loadLinkPreview。） */
    let file = it.file;
    if (!it.isImg) {
      file = coverFileFor(this.app, it.file, false);
      /* 快取裡的封面檔要跟這張卡的 it.src 是同一個檔才用。
         it.src 在項目建立後就凍結，中途封面若被改掉，兩者會指向不同的圖。
         比對時去掉 ?mtime：圖檔本身被修改過只是 mtime 不同，仍是同一個檔。 */
      if (file && String(this.app.vault.getResourcePath(file)).split('?')[0] !== String(it.src || '').split('?')[0]) file = null;
    }
    // 沒有可縮的檔案、小圖、GIF、SVG、非點陣圖：本來就不貴（或不能縮），直接用原圖
    if (!file || !thumbs || thumbs.shouldSkip(file)) { useOriginal(); return; }

    const ready = thumbs.urlFor(file);
    if (ready) { this.applyDim(img, it); img.src = ready; return; }

    // 先用長寬比佔好高度（若已知），避免縮圖填入時整牆重排
    this.applyDim(img, it);
    img.addClass('gn-img-pending');
    const fill = (url) => {
      if (!img.isConnected) return;                 // 已經捲走 / 重畫過了
      img.removeClass('gn-img-pending');
      img.src = url || it.src;                      // 做不出縮圖 → 退回原圖
    };
    if (it.isImg) {
      /* 排隊中被丟掉（另一個面板換資料夾、或卸載別張卡時 cancel 到同一個路徑）→
         這張圖還在畫面上就直接重排。圖片卡本來就是建卡當下就排，不經過觀察器（2026-11-24） */
      const onThumb = (url) => {
        if (url === THUMB_DROPPED) { if (img.isConnected) thumbs.request(file, onThumb); return; }
        fill(url);
      };
      thumbs.request(file, onThumb);
      return;
    }

    /* 筆記封面：卡片捲進視野才排進縮圖佇列（與內文預覽、og 圖、PDF 縮圖共用 _ogObserver）。
       ⚠️ 不能建卡當下就排：分批渲染一次建 40（手機）／120（桌機）張卡，縮圖佇列是 LIFO，
          最先建的＝畫面最上方的封面反而排在最後才做，首屏要等整批做完才出來。
       排進佇列的卡片登記在 _coverWaits：卸載時才知道能不能取消（見 unregisterCard）。 */
    const card = img.closest('.gn-card');
    const path = file.path;
    const go = () => {
      if (!img.isConnected) return;
      if (card) {
        const w = this._coverWaits || (this._coverWaits = new Map());
        let set = w.get(path);
        if (!set) { set = new Set(); w.set(path, set); }
        set.add(card);
        card._coverWaitPath = path;
      }
      thumbs.request(file, (url) => {
        if (card) this.dropCoverWait(card);
        /* 排隊中被丟掉（2026-11-24，見 thumbs.js dropPending）：卡片還在畫面上 →
           放回觀察器，捲到時再排（比照 requeueLazy）；已經被換掉就什麼都不做。 */
        if (url === THUMB_DROPPED) {
          if (!img.isConnected) return;
          if (card && this._ogObserver) {
            card._coverThumbGo = go;
            try { this._ogObserver.observe(card); } catch (e) {}
          } else go();
          return;
        }
        fill(url);
      });
    };
    if (card && this._ogObserver) card._coverThumbGo = go;   // makeCard 會把卡片掛上觀察器
    else go();
  }

  /* 卡片不再等它的封面縮圖（縮圖到了、或卡片被卸載）。回傳原本在等的圖檔路徑。 */
  dropCoverWait(card) {
    const p = card && card._coverWaitPath;
    if (!p) return null;
    card._coverWaitPath = null;
    const set = this._coverWaits && this._coverWaits.get(p);
    if (set) { set.delete(card); if (!set.size) this._coverWaits.delete(p); }
    return p;
  }

  /* 還有筆記卡在等這張圖的縮圖嗎（取消前要先問：同一張圖可能是好幾則筆記的封面）。 */
  coverWaiting(path) {
    const set = this._coverWaits && this._coverWaits.get(path);
    return !!(set && set.size);
  }

  applyDim(img, itOrKey) {
    const key = this.dimKeyOf(itOrKey);
    if (!key) return;
    const idx = this.plugin._dimIndex || (this.plugin._dimIndex = {});
    const d = idx[key];
    if (d && d[0] > 0 && d[1] > 0) img.style.aspectRatio = d[0] + ' / ' + d[1];
    // 一律掛一次性 load：沒快取時建立、有快取時校正（圖片被換掉長寬比會變）。
    // {once:true} 會自動解除，不會累積監聽器；這裡也**不呼叫** scheduleLayout——
    // 重排交給 masonry container 的捕獲監聽統一處理，避免同一張圖排兩次。
    img.addEventListener('load', () => {
      const w = img.naturalWidth, h = img.naturalHeight;
      if (!w || !h) return;
      const prev = idx[key];
      if (prev && prev[0] === w && prev[1] === h) return;   // 沒變就不寫、不存檔
      idx[key] = [w, h];
      img.style.aspectRatio = w + ' / ' + h;
      this.plugin.saveDimIndex();
    }, { once: true });
  }

  // 連結預覽縮圖：無封面的 md 若含外部連結，抓該網頁 og:image、
  // 把圖片下載到外掛的 og-cache/ 資料夾持久保存（跨工作階段/裝置沿用，只抓一次）。
  async loadLinkPreview(file, card) {
    const plugin = this.plugin;
    const idx = plugin._ogIndex || (plugin._ogIndex = {});
    const a = this.app.vault.adapter;
    const dir = plugin.ogCacheDir();
    const put = (resUrl) => {
      if (!resUrl || !card.isConnected) return;
      const img = card.createEl('img');
      /* key 用 'og:<筆記路徑>'：og 圖存在外掛資料夾、沒有 vault 路徑可用，
         但一則筆記固定對應一張 og 圖，用筆記路徑當 key 一樣跨工作階段穩定。 */
      this.applyDim(img, 'og:' + file.path);
      img.src = resUrl;
      img.loading = 'lazy';
      img.addClass('gn-linkimg');
      card.appendChild(img);   // 滿版圖片
      /* 圖已經在 DOM 裡了 → 解除「等圖」狀態，之後由 img.complete 那關把守。
         這裡直接設值而不呼叫 dropLateFlag()：本函式結尾已經有 relayoutWalls()，
         不必再排一次量測。 */
      card._lateImg = false;
      // 載入成功 → 以圖代文：改成圖片卡。
      // 內文預覽**不刪除**（只是被 CSS 收起來），hover 時才展開 → 圖跟文都留得住。
      img.onload = () => {
        card.addClass('gn-has-img');
        this.autoTintCard(card, img, 'og:' + file.path);   // 連結預覽圖也套自動底色
        /* 這裡不用再叫 relayoutWalls()：圖片 load 會被 masonry 容器的捕獲監聽、
           以及虛擬牆 grid 上的捕獲監聽各接一次，重排本來就會發生。
           以前這支在 put / onload / onerror 連叫三次，等於同一張圖排三輪。 */
      };
      img.onerror = () => { img.remove(); dropLateFlag(); this.relayoutWalls(card); };
      this.relayoutWalls(card);
    };
    /* 「這張卡不會再長出圖了」→ 解除延後量測的旗標，讓虛擬牆去量它的真實高度。
       每一條「確定沒有圖」的出口都要呼叫，否則卡片會永遠停在未定案狀態，
       高度一直沿用估計值、和實際版面對不上。 */
    const dropLateFlag = () => { if (card._lateImg) { card._lateImg = false; this.relayoutWalls(card); } };
    try {
      const c = this.app.metadataCache.getFileCache(file);
      const content = await this.app.vault.cachedRead(file);
      const url = firstExternalUrl(c && c.frontmatter, content);
      if (!url) {
        /* 沒有外部連結。記錄已經是這個結果就不要再存一次（2026-09-30）：
           以前每張純文字筆記卡捲進視野都無條件重寫這一筆並觸發存檔，
           捲一面沒有連結的筆記牆＝每停 0.8 秒把 129KB 的索引整檔重寫、同步一次，
           內容卻一個位元都沒變（索引 1,094 筆裡有 633 筆是這種）。 */
        const prev = idx[file.path];
        if (!prev || prev.url !== null || prev.file) {
          idx[file.path] = { url: null, file: null };
          plugin.saveOgIndex();
        }
        dropLateFlag();
        return;
      }
      // 快取命中（同筆記、同來源網址）
      const rec = idx[file.path];
      if (rec && rec.url === url) {
        if (rec.file) {
          const p = dir + '/' + rec.file;
          if (await a.exists(p)) { put(a.getResourcePath(p)); return; }
          // 快取檔遺失 → 往下重抓
        } else if (rec.failTs) {
          /* 網路失敗的負記錄：15 分鐘內不再重打。
             以前 catch 什麼都不寫 → 離線或網站掛掉時，那張卡每捲進視野一次就重打一輪。 */
          if (Date.now() - rec.failTs < OG_FAIL_TTL) { dropLateFlag(); return; }
        } else {
          dropLateFlag();
          return;   // 查過確定「這頁就是沒有 og:image」→ 不重抓（刻意設計，非失敗）
        }
      }
      /* 隱私開關（2026-11-24）：「卡片牆自動抓取連結預覽圖」關閉時，到這裡為止都只用本機快取，
         不發任何網路請求。已經快取的圖在上面就顯示了，關掉不會讓它們消失。
         這個開關與「連結卡片」無關——以前沒有任何方法能讓卡片牆不連網。 */
      if (plugin.state && plugin.state.fetchLinkPreviewImages === false) { dropLateFlag(); return; }
      if (!card.isConnected) return;   // 排隊前先確認卡片還在畫面上
      /* 網路段受併發閘管制（桌機 3／手機 2）＋ per-path 去重：
         以前一屏 20–40 張無封面的連結筆記會各自起跑，數十個 requestUrl 互搶頻寬。 */
      const fname = await plugin.ogGate.run('og:' + file.path, () => this.fetchOgImage(file, url));
      /* 排隊中被丟掉（換頁）→ 卡片放回觀察佇列，**保留** _lateImg：
         這張卡之後還會再跑一次，現在量它一樣會量到沒有圖的矮高度。 */
      if (fname === GATE_DROPPED) { this.requeueLazy(card, '_ogFile', file); return; }
      if (fname && card.isConnected) put(a.getResourcePath(dir + '/' + fname));
      dropLateFlag();
    } catch (e) { dropLateFlag(); /* 靜默：保留無圖，下次可再試 */ }
  }

  /** 抓網頁 og:image → 縮圖 → 存進 og-cache/，回傳檔名（無圖或失敗回 null）。
   *  只由 ogGate 呼叫，確保同時在飛的請求數受控。 */
  async fetchOgImage(file, url) {
    const plugin = this.plugin;
    const idx = plugin._ogIndex || (plugin._ogIndex = {});
    const a = this.app.vault.adapter;
    const dir = plugin.ogCacheDir();
    // 網路失敗 → 記時間戳，短期內不重試（與「確定無圖」的永久負記錄區分開）
    const fail = () => { idx[file.path] = { url, file: null, failTs: Date.now() }; plugin.saveOgIndex(); return null; };
    try {
      /* 抓網頁 HTML → 解析 og:image。
         兩個請求都要設等待上限（2026-09-30）：requestUrl 不能中止，對方不回應時 promise
         會一直掛著、佔住併發閘的名額（桌機 3／手機 2），直到底層連線自己放棄為止。
         名額被佔滿的那段時間，整面牆的連結預覽圖都出不來。
         逾時會丟例外 → 落到下面的 catch 記成網路失敗。 */
      const res = await withTimeout(requestUrl({ url, method: 'GET', throw: false }));
      if (!res || res.status >= 400) return fail();
      let imgUrl = ogImageFrom(res.text, url);
      // Meta 系（Threads/IG）og:image 過濾：-19/ 是作者頭像、rsrc.php 是 logo 佔位圖，
      // 都不是內容、不配當卡片封面 → 記 null（-15/ 的貼文照片照常使用）
      if (imgUrl && (/rsrc\.php|static\.cdninstagram/.test(imgUrl) || /\/t\d+[\d.-]*-19\//.test(imgUrl))) imgUrl = null;
      if (!imgUrl) { idx[file.path] = { url, file: null }; plugin.saveOgIndex(); return null; }
      // 下載圖片位元組 → 存進 og-cache/
      const ir = await withTimeout(requestUrl({ url: imgUrl, method: 'GET', throw: false }));
      if (!ir || !ir.arrayBuffer || ir.arrayBuffer.byteLength < 64) return fail();
      /* 確認拿到的真的是圖（2026-11-24）。以前只看長度 ≥ 64 bytes：
         404／403 的 HTML 錯誤頁、CDN 的登入牆也會被當成圖片永久存進 og-cache，
         卡片顯示破圖、而且因為有快取記錄永遠不會重抓。
         條件：HTTP 200，且 content-type 是 image/*，或檔頭能被 dims.js 認出是圖片
         （有些 CDN 回 application/octet-stream，靠檔頭判斷）。不通過走 fail() 的短期負記錄。 */
      if (ir.status !== 200) return fail();
      const ctype = String((ir.headers && (ir.headers['content-type'] || ir.headers['Content-Type'])) || '').toLowerCase();
      if (!ctype.startsWith('image/') && !imageSizeFromBytes(ir.arrayBuffer)) return fail();

      let bytes = ir.arrayBuffer;
      const extM = imgUrl.split('?')[0].match(/\.(jpe?g|png|gif|webp|avif)$/i);
      let ext = extM ? extM[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
      /* 卡片最寬約 300px，但 og:image 常是 1200×630 以上的原圖，過去原封不動落地
         → og-cache 實測長到 70MB。比照 linkcard 的做法縮小再存（同一支函式）。
         規則見檔案開頭「og-cache 治理」：超過 300KB 或長邊超過 OG_MAX_EDGE 就縮。
         尺寸只讀檔頭（位元組本來就在手上），不為了判斷多解碼一次；讀不出來＝只看大小。
         GIF 縮完會變成靜態 JPEG（取第一格）、PNG 的透明會沒有 —— 與舊規則相同的既有行為。
         縮圖失敗（回 null 或丟例外）一律用原始位元組落地。 */
      if (exceedsImageBudget(bytes.byteLength, imageSizeFromBytes(bytes), OG_MAX_IMAGE_BYTES, OG_MAX_EDGE)) {
        const mime = String(ir.headers?.['content-type'] || ir.headers?.['Content-Type'] || 'image/jpeg').split(';')[0];
        let small = null;
        try { small = await downscaleBytes(bytes, mime, OG_DOWNSCALE_WIDTH, 0.82, OG_MAX_EDGE); } catch (e) {}
        if (small) { bytes = small.bytes; ext = small.ext; }
      }

      /* 檔名（2026-11-24 改）：以前是 hashStr(筆記路徑)。改名只搬索引、不改圖檔名，
         之後又有新筆記用到同一個舊路徑（例如又一篇 Untitled.md）就寫到同一個檔名，
         把改名後那篇的預覽圖蓋掉。現在：
           • 網址一起納入雜湊，改用 64 位元的 hash64（與 thumbs.js 同一支）；
           • 寫入前再確認索引裡沒有「別的筆記」指向同一檔名，有就加序號。
         既有的快取不受影響：索引存的是實際檔名，舊項目照舊讀得到，不會被重抓。 */
      const base = hash64(file.path + '\n' + url);
      const usedByOthers = new Set();
      for (const k of Object.keys(idx)) {
        if (k !== file.path && idx[k] && idx[k].file) usedByOthers.add(idx[k].file);
      }
      let fname = base + '.' + ext;
      for (let n = 2; usedByOthers.has(fname) && n < 100; n++) fname = base + '-' + n + '.' + ext;
      if (usedByOthers.has(fname)) return fail();
      if (!(await a.exists(dir))) await a.mkdir(dir);
      await a.writeBinary(dir + '/' + fname, bytes);
      idx[file.path] = { url, file: fname, ts: Date.now() };
      plugin.saveOgIndex();
      return fname;
    } catch (e) { return fail(); }
  }

  // macOS overlay 捲軸：捲動中才顯示（掛 .gn-scrolling，停止 700ms 後移除淡出）
  wireOverlayScrollbar(el) {
    el.addEventListener('scroll', () => {
      if (!el.hasClass('gn-scrolling')) el.addClass('gn-scrolling');
      clearTimeout(el._gnSbT);
      el._gnSbT = setTimeout(() => el.removeClass('gn-scrolling'), 700);
    }, { passive: true });
  }

  // ── 左欄捲動位置記憶（資料夾/標籤各記一份，存進 data.json 跨工作階段） ──
  // 為何需要：render() 會 contentEl.empty() 重建左欄，treeScroll.empty() 也會把內容高度歸零，
  // 兩者都讓 scrollTop 被夾回 0 → 點資料夾就「跳回頂端」。
  treeScrollStore() {
    const s = this.plugin.state;
    if (!s.treeScrollTop || typeof s.treeScrollTop !== 'object') s.treeScrollTop = { folder: 0, tag: 0 };
    return s.treeScrollTop;
  }

  treeScrollKey() { return this.plugin.state.leftMode === 'tag' ? 'tag' : 'folder'; }

  // 使用者手動捲動時記錄（重畫過程中上鎖，避免被 empty() 觸發的 scroll=0 蓋掉）
  saveTreeScroll() {
    const el = this._treeScroll;
    if (!el || !el.isConnected || this._treeScrollLock) return;
    this.treeScrollStore()[this.treeScrollKey()] = el.scrollTop;
    clearTimeout(this._treeScrollT);
    this._treeScrollT = setTimeout(() => this.plugin.saveState(), 500);   // 去抖寫檔
  }

  // 重畫後還原捲動位置（rAF 再校一次：首次設定時 scrollHeight 可能還沒成形）
  restoreTreeScroll() {
    const el = this._treeScroll;
    if (!el) { this._treeScrollLock = false; return; }
    const top = this.treeScrollStore()[this.treeScrollKey()] || 0;
    const apply = () => {
      if (!el.isConnected) return;
      el.scrollTop = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight));
    };
    apply();
    requestAnimationFrame(() => { apply(); this._treeScrollLock = false; });
  }

  /* 標籤面板（2026-08-10 最終版）：**內嵌在右欄、表頭下方、卡片上方**，展開時把卡片往下推。
     沿革：08-01 是右欄底部的常駐浮動面板 → 當天稍早改成工具列按鈕下方的浮層 →
     最後定案內嵌。內嵌的好處是「篩選中」這件事一直看得見，不像浮層收起後只剩一顆亮著的鈕。

     ⚠️ 開合**不重畫**，只切 .gn-tagbar-open 這個 class：
       · 卡片牆是 position:relative 的正常流元素，上面多一塊自然就被推下去
       · 不重畫就沒有「錨點被 empty 掉」的問題（浮層版為此得寫 reanchorHeadButtons）
     ⚠️ 高度用 interpolate-size 補間 0 ↔ auto —— 不必量高度、標籤幾行都適用。 */
  // 標籤晶片：點擊即篩選卡片牆（可複選、再點取消），右鍵可改名／刪除
  fillTagChips(body, tags) {
    for (const it of tags) {
      const chip = body.createDiv('gn-more-chip');   // 沿用「⋯ 更多」面板的晶片樣式
      chip.toggleClass('gn-more-chip-on', !!(this._tagFilter && this._tagFilter.has(it.tag)));
      // 只顯示標籤名，數量移到 tooltip —— 晶片並排時數字會讓每個寬度不一、視覺很碎
      chip.setText('#' + it.tag);
      chip.setAttr('aria-label', '#' + it.tag + ' · ' + it.n);
      chip.onclick = () => {
        if (!this._tagFilter) this._tagFilter = new Set();
        if (this._tagFilter.has(it.tag)) this._tagFilter.delete(it.tag);
        else this._tagFilter.add(it.tag);
        chip.toggleClass('gn-more-chip-on', this._tagFilter.has(it.tag));
        this.rerenderMain();   // 只重畫卡片牆，面板留著繼續點
      };
      /* 鍵盤（2026-11-24，桌機）：Enter／空白＝點一下。點完會 rerenderMain 整面重建，
         這顆晶片也被換掉 → 用 data-gn-tag 找回新的同一顆，焦點才不會掉。
         aria-pressed：晶片是開關（選中＝篩選中）。 */
      if (!document.body.classList.contains('is-mobile')) {
        chip.dataset.gnTag = it.tag;
        chip.setAttr('aria-pressed', String(chip.hasClass('gn-more-chip-on')));
        this.wireKeyButton(chip, () => this._main && Array.from(this._main.querySelectorAll('.gn-tagbar .gn-more-chip'))
          .find((c) => c.dataset.gnTag === it.tag));
      }

      /* 右鍵（手機長按）→ 改名 / 刪除。
         沿用標籤樹那一套 renameTag / deleteTag —— 它們會同時處理
         frontmatter 的 tags 與子標籤（#a/b 會跟著 #a 一起改）。 */
      this.wireContextMenu(chip, () => {
        const menu = new Menu();
        menu.addItem((i) => i.setTitle(t('Rename tag')).setIcon('pencil').onClick(() => {
          new InputModal(this.app, t('Rename tag'), it.tag, async (name) => {
            const target = String(name || '').trim().replace(/^#/, '');
            if (!target || target === it.tag) return;
            await this.renameTag(it.tag, target);
            // 篩選中的舊名要跟著換，否則改完卡片牆會突然變空
            if (this._tagFilter && this._tagFilter.has(it.tag)) {
              this._tagFilter.delete(it.tag);
              this._tagFilter.add(target);
            }
            this.render();
          }, t('Rename')).open();
        }));
        menu.addItem((i) => i.setTitle(t('Copy path')).setIcon('link')
          .onClick(() => copyToClipboard('#' + it.tag)));
        menu.addSeparator();
        menu.addItem((i) => i.setTitle(t('Delete tag')).setIcon('trash').setWarning(true).onClick(() => {
          new ConfirmModal(this.app,
            t('Remove #{{tag}} (and its sub-tags) from all notes?', { tag: it.tag }),
            async () => {
              await this.deleteTag(it.tag);
              if (this._tagFilter) this._tagFilter.delete(it.tag);
              this.render();
            }).open();
        }));
        return menu;
      });
    }
  }

  // 只重畫左樹（展開/收合/最愛/資料夾配色用）；沒左樹快取就退回整頁
  refreshTree() {
    if (this._treeScroll && this._treeScroll.isConnected && this._buildTree) {
      this.treeScrollStore()[this.treeScrollKey()] = this._treeScroll.scrollTop;   // 清空前先記住
      this._treeScrollLock = true;
      const before = this.treeSnapshot();   // 動畫：重建前先記位置
      const focusKey = this.treeFocusKey(); // 鍵盤：焦點在樹裡 → 重建後還給同一列
      this._treeScroll.empty();
      this._buildTree();   // 內部結尾會 restoreTreeScroll() 並解鎖
      this.restoreTreeFocus(focusKey);
      this.treePlay(before);               // 動畫：把新舊位置差補成滑動
    } else { this.render(); }
  }

  /* ── 資料夾樹的動態（FLIP）──
     樹是「整棵重建」的（扁平的 .gn-tnode 清單、靠 --gn-depth 縮排），
     所以無法用 CSS transition —— 新元素沒有起始值可以過渡。
     改用 FLIP：重建前記位置，重建後從舊位置動畫到新位置。
       • 原本就在的列 → 滑動（收合時下方的列自然往上遞補）
       • 新出現的列   → 淡入 + 微幅下滑（展開時子資料夾滑出來）
       • 箭頭         → 從舊角度轉到新角度
     只動 transform / opacity，不觸發版面重算。
     這一套同時涵蓋展開、收合、拖曳排序、最愛開合——因為全都走 refreshTree()。 */

  motionOk() {
    if (this.plugin.state.reduceMotion) return false;
    try { return !window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return true; }
  }

  treeSnapshot() {
    if (!this.motionOk() || !this._treeScroll) return null;
    const rows = this._treeScroll.querySelectorAll('.gn-tnode[data-path]');
    // 樹太大就跳過：offsetTop 會強制版面計算，幾百列以上不划算
    if (!rows.length || rows.length > 400) return null;
    const map = new Map();
    rows.forEach((el) => map.set(el.dataset.path, {
      top: el.offsetTop,
      open: el.classList.contains('gn-topen'),
    }));
    return map;
  }

  /* ⚠️ 這裡刻意分成「先全部讀、再全部寫」兩輪，不要合併回一個迴圈。
     el.animate() 會在該元素掛上新的動畫效果 → 使樣式失效；
     下一圈再讀 el.offsetTop 就必須強制重算樣式與版面。
     一個迴圈裡 read→write→read 交錯的話，400 列就是 400 次強制版面計算，
     展開資料夾會明顯頓一下（掉 3–7 幀）。 */
  treePlay(before) {
    if (!before || !this._treeScroll) return;
    const DUR = 170, EASE = 'cubic-bezier(.2,.7,.2,1)';
    const rows = [...this._treeScroll.querySelectorAll('.gn-tnode[data-path]')];

    // ── 第一輪：只讀，不碰任何會讓樣式失效的東西 ──
    const plan = rows.map((el) => {
      const prev = before.get(el.dataset.path);
      return {
        el,
        prev,
        top: prev ? el.offsetTop : 0,                     // 只有需要算位移的才讀
        nowOpen: el.classList.contains('gn-topen'),
        caret: prev ? el.querySelector('.gn-tcaret') : null,
      };
    });

    // ── 第二輪：只寫 ──
    for (const p of plan) {
      if (!p.prev) {   // 新出現：淡入
        p.el.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }],
          { duration: DUR, easing: EASE });
        continue;
      }
      const dy = p.prev.top - p.top;   // 位置有變 → 從舊位置滑過來
      if (dy) p.el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }],
        { duration: DUR, easing: EASE });

      // 箭頭：展開狀態改變時轉 90°（靜態角度由 CSS 的 .gn-topen 決定）
      if (p.caret && p.prev.open !== p.nowOpen) {
        p.caret.animate(
          [{ transform: `rotate(${p.prev.open ? 90 : 0}deg)` }, { transform: `rotate(${p.nowOpen ? 90 : 0}deg)` }],
          { duration: DUR, easing: EASE });
      }
    }
  }

  /* ===== 左樹的鍵盤操作（2026-11-24，桌機限定）=====
     roving tabindex：整棵樹只有一列 tabindex=0（目前選取的資料夾；沒有就第一列），
     其餘 -1 → Tab 一次就進樹、再 Tab 一次就離開，不必按過幾百列。
     列的集合＝根目錄列＋所有資料夾列（TREE_KB_SEL）；最愛與標籤樹這次沒有納入。

     按鍵（焦點在某一列時）：
       ↑／↓        上一列／下一列（只在看得到的列之間：收合的子資料夾本來就不在 DOM 裡）
       →           收合中 → 展開；已展開 → 移到第一個子列
       ←           展開中 → 收合；已收合或沒有子列 → 移到父列（第一層的父列是根目錄列）
       Home／End   第一列／最後一列
       空白鍵      開啟資料夾（與沒按修飾鍵的點擊同一條路徑）
       Enter       改名 —— 刻意保留：列上原本就有「Enter＝原地改名（macOS Finder 風格）」，
                   點擊選取後還會特地把焦點給該列「讓 Enter 能改名」，這是既有的設計，不是意外。
                   根目錄列不能改名，Enter 在它身上＝開啟。
       F2          改名（Windows／多數檔案總管的慣例，跟 Enter 同一件事）
     不攔截的情況：改名輸入框裡的按鍵（target 不是列本身）、排序模式、多選模式、
       輸入法選字中、有按 Cmd／Ctrl／Alt（留給 Obsidian 與系統的快捷鍵）。 */
  treeKbRows() {
    return this._treeScroll ? Array.from(this._treeScroll.querySelectorAll(TREE_KB_SEL)) : [];
  }
  // 列的身分：根目錄列用 '/'（資料夾路徑不會是 '/'），其餘用路徑
  treeKbKey(el) { return el.dataset.gnRoot ? '/' : el.dataset.path; }
  setTreeRoving(el) {
    for (const r of this.treeKbRows()) r.tabIndex = r === el ? 0 : -1;
  }
  syncTreeRoving() {
    const rows = this.treeKbRows();
    if (!rows.length) return;
    this.setTreeRoving(rows.find((r) => r.hasClass('gn-tsel')) || rows[0]);
  }
  /* 焦點目前在樹的哪一列（不在樹裡回 null）。重畫前呼叫，重畫後交給 restoreTreeFocus。
     焦點在列裡的改名輸入框也算那一列：改名送出會整頁重畫，送出後焦點要回到樹上。
     手機一律回 null —— 手機不做鍵盤導覽，重畫後也不去動焦點。 */
  treeFocusKey() {
    if (document.body.classList.contains('is-mobile')) return null;
    const ts = this._treeScroll;
    if (!ts || !ts.isConnected) return null;
    const a = (ts.doc || document).activeElement;
    if (!a || !ts.contains(a)) return null;
    const row = a.closest && a.closest(TREE_KB_SEL);
    return row ? this.treeKbKey(row) : null;
  }
  /* 把焦點還給同一列；那一列已經不在了（改名、刪除、被收合）就給 roving 的那一列，
     總之不讓焦點掉到 body 上。preventScroll：捲動位置交給 restoreTreeScroll，不要搶。 */
  restoreTreeFocus(key) {
    if (key == null) return;
    const rows = this.treeKbRows();
    const el = rows.find((r) => this.treeKbKey(r) === key) || rows.find((r) => r.tabIndex === 0);
    if (!el) return;
    this.setTreeRoving(el);
    try { el.focus({ preventScroll: true }); } catch (e) {}
  }
  onTreeKey(e) {
    if (isImeKey(e)) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const row = e.target;
    if (!row || !row.matches || !row.matches(TREE_KB_SEL)) return;   // 改名輸入框等子元素：不攔
    if (this.folderReorderMode || this.folderSelMode) return;          // 這兩個模式有自己的操作方式
    if (this.plugin.state.leftMode === 'tag') return;
    const rows = this.treeKbRows();
    const i = rows.indexOf(row);
    if (i < 0) return;
    const isRoot = !!row.dataset.gnRoot;
    const path = isRoot ? '' : row.dataset.path;
    const go = (el) => {
      if (!el) return;
      this.setTreeRoving(el);
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'nearest' });
    };
    switch (e.key) {
      case 'ArrowDown': go(rows[i + 1]); break;
      case 'ArrowUp': go(rows[i - 1]); break;
      case 'Home': go(rows[0]); break;
      case 'End': go(rows[rows.length - 1]); break;
      case 'ArrowRight': {
        if (isRoot) { go(rows[i + 1]); break; }               // 根目錄永遠是展開的
        if (!row.hasClass('gn-thaskids')) break;
        if (!row.hasClass('gn-topen')) { this.toggleExpand(path); break; }   // refreshTree 會把焦點還回這一列
        const next = rows[i + 1];
        if (next && !next.dataset.gnRoot && next.dataset.path.startsWith(path + '/')) go(next);
        break;
      }
      case 'ArrowLeft': {
        if (isRoot) break;
        if (row.hasClass('gn-thaskids') && row.hasClass('gn-topen')) { this.toggleExpand(path); break; }
        const cut = path.lastIndexOf('/');
        const parent = cut < 0 ? '' : path.slice(0, cut);
        go(parent
          ? rows.find((r) => !r.dataset.gnRoot && r.dataset.path === parent)
          : rows.find((r) => r.dataset.gnRoot));
        break;
      }
      case ' ':
        this.openTreeRow(row);
        break;
      case 'Enter':
        if (!isRoot) return;   // 資料夾列：交給列自己的 onkeydown（改名），這裡不擋也不重複處理
        this.openTreeRow(row);
        break;
      case 'F2': {
        if (isRoot) break;
        const f = this.app.vault.getAbstractFileByPath(path);
        const nameEl = row.querySelector('.gn-tname');
        if (f instanceof TFolder && nameEl) this.inlineRenameFolder(f, nameEl);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  }
  /* 鍵盤「開啟資料夾」：與沒按修飾鍵的點擊同一個結果（離開多選 → 導覽）。
     navigate() 會整頁重畫，焦點由 renderInner 的 treeFocusKey／restoreTreeFocus 還回這一列。 */
  openTreeRow(row) {
    if (row.dataset.gnRoot) { this.navigate(''); return; }
    if (this.selFolders.size) this.clearFolderSel();
    this.navigate(row.dataset.path);
  }

  toggleExpand(path) {
    const set = new Set(this.plugin.state.expandedFolders || []);
    if (set.has(path)) set.delete(path); else set.add(path);
    this.plugin.state.expandedFolders = [...set];
    this.plugin.saveState();
    this.refreshTree();
  }

  // 清掉所有樹狀列的拖曳落點提示
  clearDropHints() {
    this.contentEl.findAll('.gn-tnode').forEach((el) => el.removeClass('gn-tmove', 'gn-tbefore', 'gn-tafter'));
  }

  /* 「把拖曳中的東西放進 targetFolder」——**所有**落點共用這一支。
     回傳 true ＝ 這是批次、已經處理掉了；false ＝ 不是批次，呼叫端自己走單一邏輯。

     為什麼要抽出來：以前 handleTreeDrop（資料夾列）自己有批次分支，
     wireMoveTarget（根目錄列）卻沒有 —— 多選 10 張卡片拖到資料夾列會全部搬走，
     拖到最上面的 vault 名稱列只搬走被抓的那一張，其餘 9 張留在原地且毫無提示。
     同一個動作兩種結果，只因為落在不同的列上。 */
  dropInto(targetFolder) {
    const d = this.drag;
    if (!d || !targetFolder) return false;
    // 拖曳的是「已選取的筆記」且有多選 → 批次移動全部選取
    if (d.kind === 'note' && this.selected.size > 1 && this.selected.has(d.path)) {
      const paths = [...this.selected];
      (async () => {
        let ok = 0, skipped = 0;
        for (const p of paths) {
          const f = asFile(this.app, p);
          // silent：逐一報會洗版（搬 20 張就 20 條），統一在最後彙總
          if (f && await this.moveItem(f, targetFolder, true)) ok++; else skipped++;
        }
        this.selected.clear();
        this.render();
        this.reportBatchMove(ok, skipped);
      })();
      return true;
    }
    // 拖曳的是「已選取的資料夾」且有多選 → 同上，資料夾版
    if (d.kind === 'folder' && d.paths && d.paths.length > 1) {
      this.moveFolderBatch(d.paths, targetFolder);
      return true;
    }
    return false;
  }

  // 批次搬移的收尾提示：一次講完搬了幾個、略過幾個
  reportBatchMove(ok, skipped) {
    if (ok && skipped) new Notice(t('Moved {{n}}, skipped {{k}}', { n: ok, k: skipped }));
    else if (ok) new Notice(t('Moved {{n}} items', { n: ok }));
    else new Notice(t('Nothing was moved'));
  }

  // 樹狀落點：into＝移進資料夾；before/after＝同層排序
  handleTreeDrop(targetFolder, zone) {
    const d = this.drag;
    if (!d) return;
    if (this.dropInto(targetFolder)) return;
    const item = this.app.vault.getAbstractFileByPath(d.path);
    if (!item) return;
    if (d.kind === 'note' || zone === 'into') { this.moveItem(item, targetFolder); return; }
    const parent = targetFolder.parent || this.app.vault.getRoot();
    const parentKey = parent.path || '/';
    const draggedParent = item.parent || this.app.vault.getRoot();
    if ((draggedParent.path || '/') !== parentKey) {
      this.moveItem(item, parent);   // 跨層：先移進目標的父資料夾
      return;
    }
    this.reorderSibling(parent, parentKey, d.path, targetFolder.path, zone);
  }

  // 更新 folderOrder[parentKey]，把 draggedPath 排到 targetPath 前/後
  reorderSibling(parent, parentKey, draggedPath, targetPath, zone) {
    const saved = (this.plugin.state.folderOrder || {})[parentKey];
    const items = subFolders(parent).map((f) => ({ folder: f, name: f.name }));
    let order = orderFolders(items, saved).map((it) => it.folder.path);   // 目前顯示順序為基底
    order = order.filter((p) => p !== draggedPath);
    let idx = order.indexOf(targetPath);
    if (idx === -1) idx = order.length;
    if (zone === 'after') idx += 1;
    order.splice(idx, 0, draggedPath);
    const orders = Object.assign({}, this.plugin.state.folderOrder);
    orders[parentKey] = order;
    this.plugin.state.folderOrder = orders;
    this.plugin.saveState();
    // folderOrder 只被 buildLevel 讀到 → 重畫左樹就好（順帶保有 FLIP 滑動動畫）
    this.refreshTree();
  }

  // render 的保護殼：內部拋例外時（手機沒 console、以前是無聲失敗），
  // ① 彈 Notice 讓人看得到錯誤 ② 不往上丟 → 呼叫端接下來的 gotoCardsMobile() 照常執行。
  render() {
    try {
      this.renderInner();
    } catch (e) {
      console.error('[Gallery Navigator] render error', e);
      new Notice(t('Gallery render error: {{msg}}', { msg: e && e.message ? e.message : e }), 10000);
    }
  }

  /* 左欄收合 / 展開（2026-08-10）。**完全就地更新，不呼叫 render()。**

     ⚠️ 這是重點：以前走 render() 整頁重畫 → 卡片牆砍掉重建，不管怎麼藏都會閃一下。
        開合其實只需要動四樣東西（左欄寬度／display、分隔桿的角色、箭頭方向、--gn-treew），
        卡片牆一張都不用重建 —— 讓 masonry 的 ResizeObserver 隨欄寬變化連續重排就好。
        手感會跟拖曳「卡片大小」滑桿一模一樣，因為機制本來就是同一套。
     ⚠️ 收合要等動畫收完才 display:none，否則寬度動畫還沒跑就先消失。
     ⚠️ 展開要先 display:'' 再等**一幀**才放寬度：同一幀內改完，瀏覽器只會看到最終值。 */
  toggleTree(nextHidden) {
    if (this._searchOn) {
      this._searchTreeOpen = !nextHidden;   // 搜尋中只切這次，不寫進 data.json
    } else {
      this.plugin.state.treeCollapsed = nextHidden;
      this.plugin.saveState();
    }
    this.applyTreeCollapsed(nextHidden);
  }

  applyTreeCollapsed(hidden) {
    const root = this.contentEl;
    const tree = this._tree, splitter = this._splitter;
    if (!tree || !tree.isConnected || !splitter) { this.render(); return; }   // 保險：結構不在就退回重畫

    const w = this.plugin.state.treeWidth || 232;
    const anim = this.motionOk();
    if (anim) root.addClass('gn-tree-animating');

    splitter.toggleClass('gn-split-handle-collapsed', hidden);
    if (this._splitToggle) {
      setIcon(this._splitToggle, hidden ? 'chevron-right' : 'chevron-left');
      this._splitToggle.setAttr('aria-label', hidden ? t('Expand folder pane') : t('Collapse folder pane'));
    }

    clearTimeout(this._treeHideT);
    if (hidden) {
      tree.style.flex = '0 0 0px';
      root.style.setProperty('--gn-treew', '-1px');   // 交界線一起滑出畫面
      this._treeHideT = setTimeout(() => { tree.style.display = 'none'; }, anim ? 200 : 0);
    } else {
      tree.style.display = '';
      requestAnimationFrame(() => {           // 已是 0 寬（收合時設的）→ 等一幀再放開才有補間
        tree.style.flex = '0 0 ' + w + 'px';
        root.style.setProperty('--gn-treew', (w + 9) + 'px');
      });
    }

    clearTimeout(this._treeAnimT);
    this._treeAnimT = setTimeout(() => root.removeClass('gn-tree-animating'), 240);
  }

  /* 工具列按鈕工廠（2026-08-10）。桌機穿上 Obsidian 原生的 .clickable-icon.nav-action-button，
     尺寸／圓角／hover 底色／:active 縮放／圖示線寬／disabled 淡化全部由 app.css 與主題提供
     —— 與 2026-08-01「Image Peek 穿上原生 lightbox class」同一個手法。

     ⚠️ 原生 class **只能在桌機掛**。`.clickable-icon` 在 app.css 有手機專屬的觸控尺寸與 padding
        規則，一掛上去手機工具列就會跟著變，而手機現況是使用者明確要保留的（2026-08-10 確認）。
        所以這裡在 JS 就分流，不是用 CSS 蓋 —— CSS 蓋不掉原生自己的手機規則。
     ⚠️ tooltip 也要分流：桌機給 aria-label 走原生 tooltip（小黑框）；手機給 title。
        兩個都給會同時跳出兩種提示。

     opts: { cls 額外 class, on 開啟中, disabled 不可用 } */
  mkBarBtn(parent, icon, label, opts) {
    const o = opts || {};
    const mobile = document.body.classList.contains('is-mobile');
    const btn = parent.createDiv('gn-btn' + (o.cls ? ' ' + o.cls : ''));
    if (o.key) btn.setAttr('data-gnk', o.key);   // 供 reanchorHeadButtons() 在重畫後找回同一顆
    if (!mobile) btn.addClass('clickable-icon', 'nav-action-button');
    setIcon(btn, icon);
    // 開啟中：桌機用原生的 .is-active（主題自帶樣式）；手機沿用 GN 的灰底膠囊
    if (o.on) btn.addClass(mobile ? 'gn-btn-on' : 'is-active');
    // 不可用：原生對 [aria-disabled=true] 有淡化規則，順便讓版位固定不跳（呼叫端不掛 onclick）
    if (o.disabled) btn.setAttr('aria-disabled', 'true');
    if (mobile) btn.setAttr('title', label);
    else btn.setAttr('aria-label', label);
    return btn;
  }

  /* 鍵盤可及性（工具列與牆內表頭共用）：.gn-btn 是 div，預設不可 focus →
     補上 button 語意與 Enter／空白鍵觸發。不可用的鈕（aria-disabled）不進 Tab 順序。
     ⚠️ 每顆按鈕只能呼叫一次：監聽器直接掛在元素上，重複呼叫會疊加成按一次觸發兩次。
        目前兩個呼叫端的按鈕都是每次重畫時新建的元素，所以不會重複。 */
  /* 2026-11-24 補：
       • this._kbOpen —— 觸發 click 的這一刻設為 true，浮層（openListPopover／openMorePopover）
         據此判斷「是鍵盤打開的」才把焦點移進去；滑鼠打開時不搶焦點，手感不變。
       • refind（可省略）—— 按下去之後元素若被重畫掉（例如標籤晶片會觸發 rerenderMain），
         用它找回新建的同一顆並把焦點還回去，鍵盤使用者才不會每按一次就掉回頁首。
       • 只認元素自己身上的按鍵（e.target === el），裡面若有輸入框不會被攔。 */
  wireKeyButton(el, refind) {
    if (!el || el.getAttr('aria-disabled') === 'true') return;
    el.setAttr('tabindex', '0');
    el.setAttr('role', 'button');
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target !== el || isImeKey(e)) return;
      e.preventDefault();
      this._kbOpen = true;
      try { el.click(); } finally { this._kbOpen = false; }
      if (refind && !el.isConnected) {
        const next = refind();
        if (next && next.isConnected) next.focus({ preventScroll: true });
      }
    });
  }

  /* 浮層的鍵盤操作（2026-11-24，桌機限定；手機不呼叫）。
     openListPopover 與 openMorePopover 共用：
       ↑／↓ 在列（與「更多」面板裡的滑桿）之間移動；Home／End 到頭尾
       Enter／空白 觸發目前這一列；Esc 關閉並把焦點還給錨點；Tab 關閉（焦點從錨點繼續往下走）
     focusFirst：是鍵盤打開的（wireKeyButton 設的 _kbOpen）才把焦點移到第一項 ——
       滑鼠打開時不搶焦點，維持原本的手感。
     ⚠️ 滑桿：←／→、Home／End、PageUp／PageDown 都留給它自己調數值；
        只有 ↑／↓ 被拿來在項目之間移動（否則焦點一進滑桿就出不來，Tab 又會關掉面板）。 */
  wirePopoverKeys(pop, anchor, close, focusFirst) {
    pop.setAttr('role', 'menu');
    for (const r of pop.querySelectorAll('.gn-more-row')) {
      r.setAttr('role', 'menuitem');
      r.setAttr('tabindex', '-1');
    }
    const items = () => Array.from(pop.querySelectorAll('.gn-more-row, input'))
      .filter((el) => !el.disabled);
    const backToAnchor = () => { if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true }); };
    pop.addEventListener('keydown', (e) => {
      if (isImeKey(e)) return;
      const list = items();
      const cur = list.indexOf(e.target);
      const onInput = e.target && e.target.tagName === 'INPUT';
      const go = (i) => { if (list[i]) list[i].focus({ preventScroll: true }); };
      switch (e.key) {
        case 'ArrowDown':
        case 'ArrowUp': {
          if (!list.length) return;
          const d = e.key === 'ArrowDown' ? 1 : -1;
          go(cur < 0 ? (d > 0 ? 0 : list.length - 1) : (cur + d + list.length) % list.length);
          break;
        }
        case 'Home': if (onInput) return; go(0); break;
        case 'End': if (onInput) return; go(list.length - 1); break;
        case 'Enter':
        case ' ': {
          if (onInput) return;
          const row = e.target.closest && e.target.closest('.gn-more-row');
          if (!row || !pop.contains(row)) return;
          e.preventDefault();
          row.click();       // 列自己的 onclick 會先關掉浮層再執行動作
          backToAnchor();    // 錨點若被這個動作重畫掉就還不回去（例如版面切換會整頁重畫）
          return;
        }
        case 'Escape':
          e.preventDefault();
          e.stopPropagation();   // document 上的 Esc 監聽不必再跑一次，也別順手清掉卡片多選
          close();
          backToAnchor();
          return;
        case 'Tab':
          // 不 preventDefault：焦點先回錨點，瀏覽器再從錨點往下一個走，等於「從選單離開」
          close();
          backToAnchor();
          return;
        default:
          return;
      }
      e.preventDefault();
    });
    if (focusFirst) {
      const first = items()[0];
      if (first) first.focus({ preventScroll: true });
    }
  }

  /* 浮層定位（2026-08-10）：所有工具列浮層共用同一套規則，不要各寫各的。
       · 垂直：貼著錨點，按鈕在畫面下半部就往上彈
       · 水平：與錨點**置中對齊**，夾在視窗內留 8px 邊距
       · 動畫原點跟著方向翻（gn-pop-up / gn-pop-center，見 gallery.css）
     ⚠️ 一定要在**內容填完之後**呼叫：空浮層量到的 offsetWidth 不是最終寬度。
     ⚠️ 設 left 前要清掉 right —— fixed 元素兩端都有值時寬度會被拉開撐爆。
     ⚠️ 視窗一律取錨點所在的那個（2026-12-23）：Obsidian 1.16 起手機側欄是獨立的 web view，
        掛在主視窗 document.body 的浮層會被側欄整片蓋住，看起來像按了沒反應。桌機彈出視窗同理。 */
  placePopover(pop, anchor) {
    const win = anchor.ownerDocument.defaultView || window;
    const rect = anchor.getBoundingClientRect();
    const up = rect.top > win.innerHeight * 0.5;
    pop.style.top = ''; pop.style.bottom = '';
    if (up) pop.style.bottom = (win.innerHeight - rect.top + 6) + 'px';
    else pop.style.top = (rect.bottom + 6) + 'px';
    pop.toggleClass('gn-pop-up', up);

    /* 左右邊界：手機抽屜以畫廊本身的範圍為準，不能用視窗寬。
       Obsidian 1.16 的 iPhone 側欄視窗與整支手機同寬（402），只露出左邊 338，
       用 innerWidth 夾會讓面板右半邊落在看不見的地方（2026-12-23 實機截圖）。 */
    const root = anchor.closest('.workspace-drawer') && anchor.closest('.gn-root');
    const box = root ? root.getBoundingClientRect() : { left: 0, right: win.innerWidth };
    pop.style.maxWidth = root ? (box.right - box.left - 16) + 'px' : '';
    const w = pop.offsetWidth;
    const centered = rect.left + rect.width / 2 - w / 2;
    pop.style.right = '';
    pop.style.left = Math.max(box.left + 8, Math.min(centered, box.right - w - 8)) + 'px';
    pop.addClass('gn-pop-center');
  }

  /* 清單式浮層（2026-08-10）：取代原生 Menu，讓排序／新建與標籤浮層長得一樣
     —— 同樣的圓角陰影、同樣的置中對齊、同樣的展開動畫與依序浮現、
     同樣「開著時錨點維持 hover、按鈕群組不縮回去」。
     rows: [{ icon, label, checked, warn, onClick }]，null 代表分隔線。 */
  openListPopover(anchor, rows) {
    /* 舊浮層一律先收掉，再決定要不要開新的。
       只擋「同錨點」不夠：工具列的 a11y 路徑是 Enter → el.click()，全程沒有 mousedown，
       closer 不會被觸發。Tab 到另一顆鈕按 Enter 時，_listPop／_listCloser／_listEsc
       會被直接覆寫 → 舊浮層變成孤兒節點留在畫面上，每換一次錨點就多漏一對
       document mousedown/keydown（閉包持有 view 參照 → 記憶體滯留）。 */
    if (this._listPop) {
      const same = this._listAnchor === anchor;
      this.closeListPopover();
      if (same) return;        // 同一顆鈕 = toggle 關閉
    }
    this.closeMorePopover();   // 浮層互斥
    const doc = anchor.ownerDocument;   // 開在按鈕所在的視窗，見 placePopover
    const pop = doc.body.createDiv('gn-more-pop gn-list-pop');
    this._listPop = pop;
    this._listAnchor = anchor;
    this.markAnchorOpen(anchor, true);

    for (const r of rows) {
      if (!r) { pop.createDiv('gn-more-sep'); continue; }
      const row = pop.createDiv('gn-more-row');
      row.toggleClass('gn-more-row-on', !!r.checked);
      row.toggleClass('gn-more-row-warn', !!r.warn);
      if (r.icon) setIcon(row.createSpan('gn-more-icon'), r.icon);
      row.createSpan('gn-more-text').setText(r.label);
      const mark = row.createSpan('gn-more-check');
      if (r.checked) setIcon(mark, 'check');
      row.onclick = () => { this.closeListPopover(); r.onClick(); };
    }

    this.placePopover(pop, anchor);
    this.staggerPopContent(pop, ':scope > *');
    // 鍵盤操作（2026-11-24，桌機限定）：鍵盤打開才把焦點移進來，見 wirePopoverKeys
    if (!document.body.classList.contains('is-mobile')) {
      this.wirePopoverKeys(pop, anchor, () => this.closeListPopover(), !!this._kbOpen);
    }

    const closer = (e) => {
      if (!this._listPop) return;
      if (this._listPop.contains(e.target) || anchor.contains(e.target)) return;
      this.closeListPopover();
    };
    const esc = (e) => { if (e.key === 'Escape') this.closeListPopover(); };
    this._listCloser = closer; this._listEsc = esc;
    setTimeout(() => {
      if (this._listPop !== pop) return;   // 還沒掛上就被關掉了
      doc.addEventListener('mousedown', closer);
      doc.addEventListener('keydown', esc);
    }, 0);
  }

  closeListPopover() {
    const doc = this._listPop ? this._listPop.ownerDocument : document;
    if (this._listCloser) { doc.removeEventListener('mousedown', this._listCloser); this._listCloser = null; }
    if (this._listEsc) { doc.removeEventListener('keydown', this._listEsc); this._listEsc = null; }
    if (this._listAnchor) { this.markAnchorOpen(this._listAnchor, false); this._listAnchor = null; }
    if (this._listPop) { this._listPop.remove(); this._listPop = null; }
  }

  /* 浮層內容的依序浮現（2026-08-10）。容器自己先縮放淡入（CSS 的 gn-pop-in），
     內容再一項一項跟上，做出「先長出盒子、東西再放進去」的層次。

     ⚠️ 延遲寫成 inline 的 --gn-i，不是用 :nth-child()：項目數是動態的（標籤可能幾十個），
        nth-child 要嘛寫死幾十條規則、要嘛只能涵蓋前幾個。
     ⚠️ 索引**上限 12**：40 個標籤 × 每階 16ms ＝ 640ms，最後一顆會慢到像卡住。
        超過的一律用同一個延遲，視覺上仍是「由上而下鋪開」但不會拖尾。
     ⚠️ 尊重系統的減少動態效果：直接不掛 class，項目就是一般的靜態內容。 */
  staggerPopContent(pop, selector) {
    if (!this.motionOk()) return;
    const items = pop.querySelectorAll(selector);
    items.forEach((el, i) => {
      el.addClass('gn-pop-item');
      el.style.setProperty('--gn-i', String(Math.min(i, 12)));
    });
  }

  /* 浮層開著時，把錨點鈕與它所屬的按鈕群組都標記成「選單開啟中」（2026-08-10）。

     ① has-active-menu ＝ Obsidian 原生 class，語意就是「這顆鈕的選單正開著」，
        主題本來就把它跟 :hover / :active 寫在一起 → 按鈕維持 hover 樣式。
     ② ⚠️ 光有 ① 不夠。Velocity 讓整個 .nav-buttons-container 平常收成 48px 小膠囊、
        只有 `.nav-header:hover > …` 時才展開。浮層一開，滑鼠就離開了工具列
        → **整塊按鈕縮回小球**，只剩一顆亮著的鈕也看不到。
        所以要在 .nav-header 上掛 gn-cluster-open，由 gallery.css 撐住展開態。
     手機沒有 .nav-header（closest 回 null）→ 這一段自然是 no-op。 */
  markAnchorOpen(anchor, on) {
    if (!anchor) return;
    anchor.toggleClass('has-active-menu', on);
    const nh = anchor.closest && anchor.closest('.nav-header');
    if (nh) nh.toggleClass('gn-cluster-open', on);
  }

  /* 搜尋鈕**之前**的那幾顆依序淡出，收完才執行 done()（2026-08-10）。
     搜尋鈕與「⋯ 更多」留在原地 —— 膠囊寬度不變，只是前段換成輸入框。

     ⚠️ 退場前先量下這幾顆佔的寬度並存起來（_searchFieldW），重畫後直接套給輸入框
        → 膠囊總寬前後一致，不會抽動。用實測而不是「按鈕數 × 44」：
        按鈕尺寸來自主題（Velocity 是 44×32），寫死等於綁死一個主題。
     ⚠️ 刻意**等動畫真的播完才重畫**：renderInner() 第一件事就是 root.empty()，
        DOM 一被清掉動畫就沒了，只會看到瞬間跳換。
     ⚠️ 用 setTimeout 不用 animationend：退場的是多個元素，事件會各觸發一次還要自己數；
        而且 reduce-motion 時根本不會有事件。 */
  morphBarOut(before, done) {
    const cluster = before && before.parentElement;
    const all = cluster ? Array.from(cluster.children) : [];
    const items = all.slice(0, all.indexOf(before));
    if (!items.length) { done(); return; }

    const first = items[0], last = items[items.length - 1];
    this._searchFieldW = Math.round(last.offsetLeft + last.offsetWidth - first.offsetLeft);

    if (!this.motionOk()) { done(); return; }
    const STEP = 22, DUR = 140;
    items.forEach((el, i) => {
      el.style.setProperty('--gn-i', String(i));   // 由左而右依序退場
      el.addClass('gn-btn-leaving');
    });
    window.setTimeout(done, (items.length - 1) * STEP + DUR);
  }

  // 收起工具列搜尋：輸入框先淡出，收完才換回按鈕（與進場對稱）
  exitBarSearch() {
    const wrap = this.contentEl.querySelector('.gn-bar-search');
    const back = () => {
      this._searchOn = false;
      this._searchQ = '';
      this._searchTreeOpen = false;   // 左欄回到「搜尋時預設收起」的初始狀態
      this._barBtnsIn = true;         // 讓重畫後的按鈕依序進場（renderInner 消費一次）
      this.render();
    };
    if (!wrap || !this.motionOk()) { back(); return; }
    wrap.addClass('gn-bar-search-leaving');
    window.setTimeout(back, 140);
  }

  /* 桌機：長在**膠囊內**的搜尋輸入框（2026-08-10）。
     取代原本「按鈕開 Modal」的流程 —— 前五顆按鈕的位置換成輸入框，
     搜尋鈕與「⋯ 更多」留在右側，膠囊總寬不變。
     ⚠️ 輸入框在 .gn-bar 上（不在 .gn-main 內）：rerenderMain() 會 empty 掉 gn-main，
        放進去的話每打一個字重畫結果就會失焦。 */
  buildBarSearch(cluster) {
    const wrap = cluster.createDiv('gn-bar-search');
    if (this._searchFieldW) wrap.style.width = this._searchFieldW + 'px';
    setIcon(wrap.createDiv('gn-bar-search-ic'), 'search');

    const input = wrap.createEl('input', { type: 'search', cls: 'gn-bar-search-input' });
    input.placeholder = t('Search full text…');
    input.value = this._searchQ || '';

    let timer = null;
    const run = async () => {
      const q = input.value.trim();
      this._searchQ = q;
      if (q && !this.plugin.search.ready) {
        this.rerenderMain();                    // 先顯示「建立索引中…」
        await this.plugin.search.ensureReady();
        if (input.value.trim() !== q) return;   // 建索引期間又打了字 → 交給後面那次
      }
      this.rerenderMain();
    };
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 150); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !isImeKey(e)) this.exitBarSearch(); });
    setTimeout(() => input.focus(), 0);
  }

  /* 搜尋輸入列。2026-08-10 抽成方法：桌機要掛在右欄（.gn-maincol）、手機掛在 root，
     位置隨平台不同，但**兩邊都必須在 .gn-main 外面** —— rerenderMain() 會 empty() 掉
     gn-main，放進去的話每次篩選／排序都會重建輸入框 → 打字打到一半失焦。
     （舊註解還寫「gn-main 有頂部淡出遮罩」，那是過期的：全份 CSS 已無任何 mask 規則。） */
  buildSearchRow(host) {
    const srow = host.createDiv('gn-search-row');
    const sinput = srow.createEl('input', { type: 'search', cls: 'gn-search-input' });
    sinput.placeholder = t('Search full text…');
    sinput.value = this._searchQ || '';

    const sclose = srow.createDiv('gn-search-clear');
    setIcon(sclose, 'x');
    sclose.setAttr('title', t('Close search'));
    const close = () => { this._searchOn = false; this._searchQ = ''; this._searchTreeOpen = false; this.render(); };
    sclose.onclick = close;

    let timer = null;
    const run = async () => {
      const q = sinput.value.trim();
      this._searchQ = q;
      if (q && !this.plugin.search.ready) {
        this.rerenderMain();                      // 先顯示「建立索引中…」
        await this.plugin.search.ensureReady();
        if (sinput.value.trim() !== q) return;    // 建索引期間又打了字 → 交給後面那次
      }
      this.rerenderMain();
    };
    sinput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 150); });
    sinput.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !isImeKey(e)) close(); });
    setTimeout(() => sinput.focus(), 0);
  }

  renderInner() {
    const app = this.app;
    const root = this.contentEl;
    // 焦點若在左樹的某一列 → 先記下是哪一列，建完樹再還回去（桌機鍵盤，見 treeFocusKey）
    const treeFocus = this.treeFocusKey();
    // 浮層都掛在 body 上 → 重畫前要收掉，不然錨點沒了它們會變孤兒留在畫面上
    this.closeMorePopover();
    this.closeListPopover();
    // 整頁重畫會丟掉左欄捲動位置 → 清空前先記下來，_buildTree() 結尾再還原
    if (this._treeScroll && this._treeScroll.isConnected) {
      this.treeScrollStore()[this.treeScrollKey()] = this._treeScroll.scrollTop;
    }
    // 右欄卡片牆的捲動位置也記下來：同一面牆重畫時還原。
    // 典型場景：拖曳卡片搬到別的資料夾 → rename 事件 → refreshViews 整頁重畫 → 沒這段會跳回頂部。
    if (this._main && this._main.isConnected) {
      // ⚠️ 用 _mainWallKey（畫面上那面牆的身分），不要當場算 mainScrollKey()
      //    —— this.path 可能已經被 syncToFile 改成新資料夾了，見 renderMainContent 的說明
      this._mainScrollSaved = { key: this._mainWallKey, top: this._main.scrollTop };
    }
    this._layout = this.effectiveLayout();   // 熱路徑（makeCard 等）只讀這個快取
    this._treeScrollLock = true;
    root.empty();
    root.addClass('gn-root');
    /* 以下兩個狀態 class 取代原本的 :has()（2026-07-31）。
       :has() 的失效範圍很廣，瀏覽器要在整棵子樹變動時重算祖先是否仍匹配；
       這兩件事 JS 本來就知道，直接掛 class 更省也更明確。
         • gn-leaf     ← 原 .workspace-leaf-content:has(> .gn-root)
         • gn-search-on ← 原 .gn-root:has(> .gn-search-row) */
    if (root.parentElement) root.parentElement.addClass('gn-leaf');
    root.toggleClass('gn-search-on', !!this._searchOn);
    // （2026-07-20 移除）待辦卡對比色計算：底色已取消，不再需要 --gn-todo-bg

    // 手機單欄時掛狀態 class：豁免「卡片最小 1:1」限制（單欄全寬卡不需要，2026-07-19）
    // ⚠️ 編輯風索引卡固定 2 欄（makeGrid 寫死）→ 即使 mobileCols 存的是 1 也不能掛這個 class，
    //    否則會套到用不到的單欄豁免規則（2026-07-20）。
    root.toggleClass('gn-mobile-1col',
      document.body.classList.contains('is-mobile')
      && this._layout !== 'editorial'
      && (this.plugin.state.mobileCols || 2) === 1);

    // 圖片卡版面（2026-07-20，設定 → 卡片牆 可選）：預設「白字疊圖」（圖滿版）；
    // 'stacked' ＝ 舊版「圖上文下」，CSS 用 .gn-imgcard-stacked 切回底層規則（見 gallery.css）。
    root.toggleClass('gn-imgcard-stacked', this._layout === 'stacked');
    root.toggleClass('gn-imgcard-editorial', this._layout === 'editorial');
    this.applyCardRadius();   // 卡片圓角（「⋯ 更多」的滑桿）：重畫後要重新套上

    // 手機：contentEl 本身就是 .view-content；它的父層（.workspace-leaf-content）
    // 在手機不是 flex 直向，導致 gn-root 撐不滿高度 → 底部工具列上方留白。
    // 這裡把父層改成 flex 直向，gn-root 的 flex:1 才能吃滿整個檢視高度。
    if (document.body.classList.contains('is-mobile') && root.parentElement) {
      const host = root.parentElement;
      host.style.display = 'flex';
      host.style.flexDirection = 'column';
      host.style.minHeight = '0';
    }

    const state = this.plugin.state;

    /* --- 頂部工具列：左＝資料夾相關（對齊左欄）、右＝卡片相關（靠右） --- */
    /* ===== 版面骨架（2026-08-10 桌機重組）=====
       桌機：**取消橫跨兩欄的頂部工具列**，按鈕依所屬欄位收進各自的欄頭
         .gn-bar.gn-bar-merged ＝ 麵包屑 + 一塊 .nav-buttons-container（全部按鈕）
         底下才是 .gn-split（左樹 / 分隔桿 / 卡片牆）
       手機：完全維持原本的底部 .gn-bar 與 [bar][searchRow][split] 的 DOM 順序
             （使用者確認手機現況已好，2026-08-10 一行都不要動）。
       ⚠️ 按鈕一律用 mkBarBtn() 建立，不要再直接 createDiv('gn-btn')。 */
    const isMobileUI = document.body.classList.contains('is-mobile');
    // 搜尋時預設收起左欄（搜尋結果是全 vault，資料夾樹沒意義）；
    // 但搜尋中仍可用收合鈕手動展開（this._searchTreeOpen 當覆寫，不寫進 data.json）
    const treeHidden = this._searchOn ? !this._searchTreeOpen : !!state.treeCollapsed;

    /* 桌機：一條橫跨兩欄的合併欄，**只放按鈕**，全部集中在同一個群組（2026-08-10）。
       以前是 barL／barR 兩段、左段寬度還要用 JS 對齊左欄，麵包屑也塞在右段
       （那兩段已於 2026-08-11 一併移除，見下方說明）。
       麵包屑已移回右欄的牆內表頭（.gn-main-head，與手機同一條路徑）——
       this._barTitle 保持 null，renderNoteWall() 的 useBarTitle 就會自動走牆內那條。
       手機：維持原本的底部兩段式工具列，一行都不動。 */
    const bar = root.createDiv('gn-bar');
    this._barTitle = null;
    if (!isMobileUI) bar.addClass('gn-bar-merged');
    /* （2026-08-11）手機的 barL / barR 兩個 .gn-bar-group 已移除。
       它們原本代表「左段＝資料夾工具、右段＝卡片工具」，但 CSS 早就寫成
       `.is-mobile .gn-bar-group { display: contents }` —— 兩段在手機**不產生任何
       視覺分隔**，所有按鈕都是 .gn-bar 的直接子元素、由 space-evenly 均分。
       也就是說它們只剩「決定 DOM 順序」這個作用，而順序現在已由下方的 order
       陣列統一決定。桌機從 08-10 起就走 cluster、根本沒用到這兩個 group。 */
    /* 搜尋列必須在 .gn-main 外面（rerenderMain 會 empty 掉它 → 輸入框失焦），
       且 DOM 順序固定是 [bar][searchRow][split]。
       ⚠️ **手機限定**：桌機的輸入框已經改成長在工具列裡（見下方 buildBarSearch）。 */
    if (isMobileUI && this._searchOn) this.buildSearchRow(root);

    /* 按鈕群組容器：桌機包成原生的 .nav-header > .nav-buttons-container，直接吃主題給的
       膠囊底、hover 展開（Velocity 用 interpolate-size 對 fit-content 做尺寸補間）、按壓縮放。
       ⚠️ 必須是 .nav-header 的**直接子元素** —— Velocity 的展開規則寫成
          `.nav-header:hover > .nav-buttons-container`，少了父層就永遠停在 height:0
          且子元素 filter:opacity(0) ＝ 整排按鈕隱形，而且不會報錯。 */
    /* 桌機搜尋開啟時，膠囊**前段**換成輸入框（搜尋鈕與「⋯ 更多」留在右側），
       膠囊本身照建，寬度不變。手機維持原況：按鈕開 GnSearchModal。 */
    const barSearch = !isMobileUI && this._searchOn;
    const cluster = isMobileUI ? null : bar.createDiv('nav-header').createDiv('nav-buttons-container');
    /* ⚠️ 按鈕**先建進暫存容器**，最後才依平台的順序 append（見本段末尾的 order 陣列）。
       桌機與手機的排列不同：桌機是一整塊、順序由使用者指定（2026-08-10）；
       手機是左右兩段、順序必須維持原況（使用者確認手機不動）。
       若照「建立順序＝DOM 順序」寫，改桌機排序就會連帶動到手機。 */
    const tray = createDiv();

    const btn = {};   // key → 元素，最後依序 append

    /* --- 兩欄：左巢狀資料夾樹 + 右筆記牆 --- */
    const split = root.createDiv('gn-split');
    const tree = split.createDiv('gn-tree');             // 左欄容器（flex 直向）
    tree.style.flex = '0 0 ' + (state.treeWidth || 232) + 'px';
    const treeScroll = tree.createDiv('gn-tree-scroll');  // 可捲動的資料夾/標籤區
    /* 資料夾多選的操作條：擺在捲動區「之後」＝固定貼左欄底部，不隨樹捲動。
       預設 display:none，updateFolderSelBar() 有選取時才打開。 */
    this._folderSelBar = tree.createDiv('gn-tselbar');
    this._folderSelBar.style.display = 'none';

    /* 左欄空白處右鍵／長按 → 新增資料夾（2026-08-18）。
       建在**根目錄**：空白處在空間語意上就是樹的最外層。要建子資料夾的路徑已經有了
       —— 在目標資料夾列上右鍵 → Create here → Folder，兩條路徑不重疊。

       ⚠️ 這是綁在容器上的選單，而列（.gn-tnode）自己的 handler 只 preventDefault、
          不 stopPropagation，事件照樣冒泡到這裡。所以要認出「這下點在列上」並回傳
          null 讓路，否則右鍵資料夾會同時彈出兩個選單。 */
    this.wireContextMenu(tree, (ctx) => {
      if (this.plugin.state.leftMode === 'tag') return null;   // 標籤模式沒有「新增資料夾」可言
      const el = ctx && ctx.target;
      // 涵蓋所有列：資料夾列、root 列、最愛列（都是 .gn-tnode）＋ 最愛標題 ＋ 操作條
      if (el && el.closest && el.closest('.gn-tnode, .gn-fav-head, .gn-tselbar')) return null;
      if (this.folderReorderMode) return null;   // 排序模式中長按不開選單（出口在底部操作條）
      const menu = new Menu();
      menu.addItem((i) => i.setTitle(t('New folder')).setIcon('folder-plus')
        .onClick(() => this.newFolder(this.app.vault.getRoot())));
      if (document.body.classList.contains('is-mobile')) {
        menu.addItem((i) => i.setTitle(t('Reorder folders')).setIcon('arrow-up-down')
          .onClick(() => this.enterFolderReorderMode()));
      }
      return menu;
    });

    const splitter = split.createDiv('gn-split-handle');
    const main = split.createDiv('gn-main');
    this._split = split; this._main = main;   // 供手機「點資料夾 → 跳右欄」使用
    this._tree = tree; this._splitter = splitter;   // 供 applyTreeCollapsed() 就地更新

    /* （2026-08-10 移除）工具列的「展開左欄」鈕。
       桌機收合後分隔桿會留成左邊界的感應區（滑過去就有紫線與箭頭），
       手機那顆本來就被 .is-mobile .gn-collapse-btn { display:none } 藏著 —— 兩邊都用不到了。 */

    /* ===== 搜尋（全文，中文 ICU 斷詞 + bigram；結果直接呈現為卡牆）=====
       桌機（2026-08-10）：點下去**整條工具列變成搜尋欄** —— 按鈕先依序淡出，
       動畫收完才重畫成輸入框（見 morphBarOut / buildBarSearch）。
       手機：維持原況，開 GnSearchModal 懸浮搜尋。 */
    const searchBtn = btn.search = this.mkBarBtn(tray, 'search',
      barSearch ? t('Close search') : t('Search notes (full-text popup)'),
      { on: barSearch });
    searchBtn.onclick = () => {
      if (barSearch) { this.exitBarSearch(); return; }   // 搜尋中 → 這顆變成關閉
      this.plugin.search.ensureReady();                  // 背景先把索引建起來
      if (isMobileUI) { new GnSearchModal(this.app, this.plugin).open(); return; }
      // 前五顆依序淡出、量好寬度，收完才重畫成輸入框
      this.morphBarOut(searchBtn, () => { this._searchOn = true; this._searchQ = ''; this.render(); });
    };

    // root 的雙欄底色分界推到「樹寬 + 分隔桿 9px」＝右欄起點，灰色涵蓋分隔桿區，不留白縫。
    // （2026-08-10：原本這支還要同步工具列左段的寬度，桌機工具列取消後只剩這件事。）
    const syncTreeVar = (w) => {
      if (isMobileUI) return;
      root.style.setProperty('--gn-treew', (w + 9) + 'px');
    };
    if (!isMobileUI && !treeHidden) syncTreeVar(state.treeWidth || 232);
    if (!isMobileUI && treeHidden) root.style.setProperty('--gn-treew', '-1px');   // 左欄收合 → 整塊主底色（-1px：連交界線一起滑出畫面）

    // 左：資料夾 ⇄ 標籤 模式切換
    const modeBtn = btn.mode = this.mkBarBtn(tray,
      state.leftMode === 'tag' ? 'hash' : 'folder',
      state.leftMode === 'tag' ? t('Current: tags (click to switch to folders)') : t('Current: folders (click to switch to tags)'),
      { on: state.leftMode === 'tag' });
    modeBtn.onclick = () => {
      state.leftMode = state.leftMode === 'tag' ? 'folder' : 'tag';
      this.plugin.saveState();
      this.render();
    };

    // 同步定位鈕已移入「⋯ 更多」面板（2026-07-19）

    /* 顯示 / 隱藏資料夾。
       ⚠️ **手機限定**（2026-08-10）：桌機已移進「⋯ 更多」面板（使用者要求），
          工具列只留六顆常用的。手機維持「有隱藏資料夾才出現」的原況。 */
    /* （2026-08-11）「顯示隱藏資料夾」的眼睛鈕已從工具列移除，兩個平台都改到「⋯ 更多」
       裡（桌機 08-10 就先移過去了，這次手機跟上）。除了統一之外還修掉一個實際問題：
       它是「有隱藏資料夾才出現」的條件式按鈕，而手機底部列是 space-evenly 均分
       → 隱藏／取消隱藏任一個資料夾，整排按鈕都會左右位移。移走之後手機固定五顆。 */

    /* 右：新建（筆記 / Canvas / Base / 資料夾）
       「在此新建」需要一個明確的「這裡」，所以兩種情況都沒有語意：
         · 搜尋牆：結果是全 vault，沒有「這個資料夾」
         · 標籤模式：左欄選的是標籤不是資料夾
       兩者 folderAt() 都會**退回上次的 this.path 或根目錄** → 檔案建到使用者沒預期的地方。
       ⚠️ 2026-08-10：以前只擋搜尋牆、漏了標籤模式，而牆面右鍵的 wireMainCreateMenu()
          從一開始就兩種都擋（`if (leftMode === 'tag') return`）—— 同一個功能的兩個入口
          行為不一致。這次一起比照，判斷條件也抽成同一個 inFolderView。
       ⚠️ **手機限定**（2026-11-21）：桌機這顆已從膠囊移到牆內表頭（使用者要求，
          見 renderNoteWall 的 .gn-head-acts）——「在此新建」的「這裡」就是那面牆，
          放在牆的表頭比放在全域工具列更貼近作用範圍。表頭只在資料夾檢視才有按鈕，
          所以標籤模式／搜尋牆在桌機自然沒有這顆，不必另外擋。
       手機維持原況：底部列是 space-evenly 均分，少一顆會讓**整排位移**。
          標籤模式下這顆仍在但不可用（aria-disabled，版位不跳）。 */
    const inFolderView = !this._searchOn && state.leftMode !== 'tag';
    if (isMobileUI && !this._searchOn) {
      const newBtn = btn.new = this.mkBarBtn(tray, 'file-plus',
        t('Create here (folder / note / canvas / base)'),
        { disabled: !inFolderView });
      if (inFolderView) newBtn.onclick = (e) => {
        e.stopPropagation();
        this.openCreatePopover(newBtn, this.folderAt(this.path));
      };
    }

    /* 排序：工具列按鈕 → 原生選單（2026-08-10 從「⋯ 更多」的清單移出來）。
       **圖示反映目前的排序**，所以不用打開也知道現在照什麼排。桌機限定。
       ⚠️ 選單開著時要 markAnchorOpen —— 否則滑鼠一移到選單上，Velocity 的
          `.nav-header:hover` 不成立，整塊按鈕會縮回小膠囊（與浮層同一個坑）。
          原生 Menu 用 onHide() 收尾。
       ⚠️ 就地更新圖示與 tooltip，不走 render()：sort 只被 renderNoteWall 讀到，
          整頁重畫會白白丟掉左樹狀態與捲動位置。
       ⚠️ tooltip 只更新「當初 mkBarBtn 掛的那一個」屬性（桌機＝aria-label），
          兩個都設會同時跳出兩種提示。 */
    {
      const sortLabel = (k) => t('Sort') + ' · ' + t(SORTS[k].label);
      let sortKey = SORTS[state.sort] ? state.sort : 'new';
      const sortBtn = btn.sort = this.mkBarBtn(tray, SORTS[sortKey].icon, sortLabel(sortKey));
      sortBtn.onclick = (e) => {
        e.stopPropagation();
        this.openListPopover(sortBtn, SORT_KEYS.map((key) => ({
          icon: SORTS[key].icon,
          label: t(SORTS[key].label),
          checked: key === sortKey,
          onClick: () => {
            sortKey = key;
            state.sort = key;
            this.plugin.saveState();
            setIcon(sortBtn, SORTS[key].icon);
            /* ⚠️ 只更新「當初 mkBarBtn 掛的那一個」屬性：桌機是 aria-label、
               手機是 title。兩個都設會同時跳出兩種提示。 */
            sortBtn.setAttr(isMobileUI ? 'title' : 'aria-label', sortLabel(key));
            this.rerenderMainKeepScroll();   // sort 只被 renderNoteWall 讀到，不必整頁重畫
          },
        })));
      };
    }

    // 右：⋯ 更多（排序 / 卡片大小滑桿 / 重新整理 → 單層浮動面板）
    const moreBtn = btn.more = this.mkBarBtn(tray, 'more-horizontal', t('More (card layout / size / corners)'));
    moreBtn.onclick = (e) => { e.stopPropagation(); this.openMorePopover(moreBtn); };

    /* 依平台把按鈕排進實際的容器（見上面 tray 的說明）。
       ⚠️ **兩個平台共用同一份順序**（2026-08-11）：新建 · 標籤模式 · 排序 · 搜尋 · 更多。
          以前手機是另一份「左段 mode·eye／右段 search·new·more」，等於同一條工具列
          維護兩份排列，改一邊很容易忘了另一邊。現在只有這一個陣列。
          （2026-11-21：桌機的「新建」移到牆內表頭，btn.new 只有手機會建，
            桌機膠囊實際是 標籤模式 · 排序 · 搜尋 · 更多 四顆。順序仍是同一份。）
          平台差異只剩**容器**（手機直接掛在 .gn-bar，桌機掛在原生膠囊 cluster）
          與**外觀**（mkBarBtn 只在桌機掛 .clickable-icon —— 那個 class 在 app.css
          有手機專屬的觸控尺寸規則，掛上去手機會跟著變，CSS 蓋不掉）。 */
    const BAR_ORDER = ['new', 'mode', 'sort', 'search', 'more'];
    if (isMobileUI) {
      for (const k of BAR_ORDER) if (btn[k]) bar.appendChild(btn[k]);
    } else {
      if (barSearch) {
        /* 搜尋中：前段換成輸入框，只留搜尋與更多。
           ⚠️ 膠囊要強制展開 —— 平常是 .nav-header:hover 才展開，
              滑鼠移開輸入框就會縮回小球，打字打到一半整條不見。 */
        cluster.parentElement.addClass('gn-cluster-open');
        this.buildBarSearch(cluster);
        for (const k of ['search', 'more']) if (btn[k]) cluster.appendChild(btn[k]);
      } else {
      for (const k of BAR_ORDER) {
        if (btn[k]) cluster.appendChild(btn[k]);
      }
      }
      /* 從搜尋欄切回按鈕時，讓按鈕依序進場（與 morphBarOut 的退場對稱）。
         旗標由 buildBarSearch 的 close() 設定，**用一次就清掉** —— 否則之後每次
         整頁重畫（換資料夾、拖卡片…）按鈕都會再抖一次。 */
      if (this._barBtnsIn) {
        this._barBtnsIn = false;
        if (this.motionOk()) {
          Array.from(cluster.children).forEach((el, i) => {
            el.style.setProperty('--gn-i', String(i));
            el.addClass('gn-btn-entering');
          });
        }
      }
    }

    // 鍵盤可及性：.gn-btn 是 div，預設不可 focus → 補上 button 語意與 Enter/Space 觸發。
    // aria-label 已由 mkBarBtn() 在建立時掛好（桌機），這裡只補 focus 與鍵盤觸發。
    if (!isMobileUI) {
      // ⚠️ 要走 Object.values(btn) 而不是容器的 children：按鈕是先建進 tray、
      //    再依順序 append 到 cluster 的，tray 這時已經空了。
      for (const el of Object.values(btn)) {
        if (!el || !el.isConnected) continue;                    // 沒被排進順序表的（如桌機的 eye）跳過
        this.wireKeyButton(el);                                  // 不可用的鈕由 wireKeyButton 略過
      }
    }

    // （2026-08-10）右欄底部的常駐標籤面板已改成工具列按鈕下方的浮層，這裡不再掛任何東西。
    this.wireOverlayScrollbar(treeScroll);    // overlay 捲軸：捲動才浮現
    this.wireOverlayScrollbar(main);
    this.wireMainCreateMenu(main);            // 卡片區空白處右鍵 →「在此新建」
    /* 收合時**保留分隔桿**當左邊界的感應區（2026-08-10）：滑鼠移過去就浮出紫線與箭頭，
       點一下展開。以前是連分隔桿一起 display:none，左邊界完全沒有 hover 目標，
       只能靠工具列那顆展開鈕（那也是當初必須留那顆鈕的原因）。 */
    if (treeHidden) { tree.style.display = 'none'; splitter.addClass('gn-split-handle-collapsed'); }

    // 手機：方案⑤ 並排雙欄一起平移（左欄 86% + 右欄 100%，兩欄同步 translateX）
    // 手指拖曳時「即時跟著手指」（inline transform 蓋掉 transition），放開才吸附到某一欄。
    if (document.body.classList.contains('is-mobile')) {
      if (this._pane === undefined) this._pane = this.path ? 'cards' : 'tree';   // 記住目前在哪一欄
      split.dataset.pane = this._pane;   // 重繪後立刻定回目前欄

      // 平移量 --gn-shift ＝ 左欄實際寬（px）；render 後與尺寸變動（旋轉螢幕）時更新
      const setShift = () => split.style.setProperty('--gn-shift', tree.offsetWidth + 'px');
      setShift();
      requestAnimationFrame(setShift);
      if (this._paneRO) this._paneRO.disconnect();
      this._paneRO = new ResizeObserver(setShift);
      this._paneRO.observe(split);

      // 保險：split 雖是 overflow:hidden，程式仍可能捲動它（scrollIntoView 會波及可捲祖先，
      // 這正是方案①「被吸回左欄」的機制）。現在定位全靠 transform → split 永遠不該有捲動量。
      split.addEventListener('scroll', () => {
        if (split.scrollLeft) split.scrollLeft = 0;
      }, { passive: true });

      const panes = [tree, main];
      const shift = () => tree.offsetWidth;
      const baseX = () => (this._pane === 'cards' ? -shift() : 0);   // 目前吸附位置
      let sx = 0, sy = 0, dir = 0, t0 = 0;   // dir: 0 未定 / 1 水平 / 2 垂直
      // ⚠️ 手勢衝突：Gallery 放在 Obsidian 的左側抽屜裡，「往左滑」會被 Obsidian 當成
      //   「關閉側欄」→ 整個抽屜被收掉、太快滑回筆記主畫面。
      //   → 畫廊內的 touch 事件一律 stopPropagation（不讓它冒泡到抽屜手勢），
      //     判定為水平手勢後再 preventDefault 雙保險（touchmove 因此不能 passive）。
      split.addEventListener('touchstart', (e) => {
        e.stopPropagation();
        if (e.touches.length !== 1) return;
        sx = e.touches[0].clientX; sy = e.touches[0].clientY; dir = 0; t0 = e.timeStamp;
      }, { passive: true });
      split.addEventListener('touchmove', (e) => {
        e.stopPropagation();
        const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
        if (!dir) {   // 先判定這次手勢是水平還是垂直（垂直交給子欄捲動）
          if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) dir = 1;
          else if (Math.abs(dy) > 12) dir = 2;
        }
        if (dir !== 1) return;
        e.preventDefault();   // 水平手勢由畫廊獨占（垂直不擋，捲動照常）
        const x = Math.max(-shift(), Math.min(0, baseX() + dx));   // 夾在左右欄兩端點之間
        for (const p of panes) { p.style.transition = 'none'; p.style.transform = 'translateX(' + x + 'px)'; }
      }, { passive: false });
      split.addEventListener('touchend', (e) => {
        e.stopPropagation();
        if (dir !== 1) { dir = 0; return; }
        const dx = e.changedTouches[0].clientX - sx;
        const dt = Math.max(1, e.timeStamp - t0);
        const flick = Math.abs(dx) / dt > 0.35;   // 快甩：位移小也換欄
        let target = this._pane;
        if (dx < 0 && (flick || -dx > shift() * 0.25)) target = 'cards';
        else if (dx > 0 && (flick || dx > shift() * 0.25)) target = 'tree';
        for (const p of panes) p.style.transition = '';   // 還原 CSS transition
        this.setPane(target);                             // data-pane 決定吸附目標
        for (const p of panes) p.style.transform = '';    // 清掉 inline → 從手指位置動畫到目標
        dir = 0;
      }, { passive: true });

      // 在左欄時，點右側露出的那一角卡片牆 → 滑過去卡片欄（不觸發卡片本身）
      main.addEventListener('click', (e) => {
        if (this._pane !== 'cards') {
          e.preventDefault();
          e.stopPropagation();
          this.setPane('cards');
        }
      }, { capture: true });
    }

    /* 拖曳分隔桿調整左樹寬度（拖完存進 data.json）。
       ⚠️ 讀寫要分離：以前每個 mousemove 都 getBoundingClientRect()（讀）再寫 flex／CSS 變數，
          讀-寫-讀-寫交錯 → 每次移動都強制同步版面重算。
          改成 rect 在 mousedown 讀一次快取，mousemove 只記座標、rAF 內才寫。 */
    let pendingW = null, dragRect = null, dragX = 0, moveRaf = 0;
    const applyW = () => {
      moveRaf = 0;
      if (!dragRect) return;
      let w = dragX - dragRect.left;
      w = Math.max(150, Math.min(dragRect.width - 200, w));
      tree.style.flex = '0 0 ' + w + 'px';
      syncTreeVar(w);   // root 的雙欄底色分界跟著左欄寬度
      pendingW = w;
    };
    const onMove = (e) => {
      dragX = e.clientX;
      if (!moveRaf) moveRaf = requestAnimationFrame(applyW);
    };
    const onUp = () => {
      document.body.style.cursor = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; applyW(); }   // 補上最後一次位置
      dragRect = null;
      if (pendingW != null) { state.treeWidth = Math.round(pendingW); this.plugin.saveState(); }
    };
    splitter.addEventListener('mousedown', (e) => {
      // ⚠️ 讀即時狀態，不用 render 當下的 treeHidden —— 就地開合不重畫，快照會過期
      if (splitter.hasClass('gn-split-handle-collapsed')) return;
      e.preventDefault();
      dragRect = split.getBoundingClientRect();   // 拖曳期間容器不會變 → 讀一次就夠
      dragX = e.clientX;
      document.body.style.cursor = 'col-resize';
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    /* 分隔線上的開合鈕（hover 分隔線時浮出，不觸發拖曳）。
       收合中箭頭朝右＝展開，展開中箭頭朝左＝收合。 */
    const splitToggle = this._splitToggle = splitter.createDiv('gn-split-toggle');
    setIcon(splitToggle, treeHidden ? 'chevron-right' : 'chevron-left');
    splitToggle.setAttr('aria-label', treeHidden ? t('Expand folder pane') : t('Collapse folder pane'));
    splitToggle.addEventListener('mousedown', (e) => e.stopPropagation());
    splitToggle.onclick = (e) => {
      e.stopPropagation();
      this.toggleTree(!splitter.hasClass('gn-split-handle-collapsed'));   // 同上：讀即時狀態
    };
    /* 鍵盤（2026-11-24，桌機）：可 Tab 到、Enter／空白開合。開合是就地更新、不重畫，
       這顆鈕一直在 → 焦點不會掉。平常 opacity: 0，:focus-visible 時由 CSS 顯示出來。
       手機整條分隔桿是 display:none，本來就沒有這顆。 */
    if (!isMobileUI) this.wireKeyButton(splitToggle);

    // 左樹內容包成可單獨重畫（展開/收合/最愛/資料夾配色只重畫這裡，不動右卡片牆）
    this._treeScroll = treeScroll;
    // 使用者手動捲左欄 → 記住位置（重畫上鎖期間的 scroll 事件會被忽略）
    treeScroll.addEventListener('scroll', () => this.saveTreeScroll(), { passive: true });
    /* 左樹的鍵盤導覽（2026-11-24，桌機限定 —— 手機的觸控行為一行都不動）。
       掛在捲動容器上做事件委派：refreshTree 只清空重建容器的內容，容器本身留著，
       所以這兩個監聽每次 renderInner 只掛一次，不會隨列數疊加。 */
    if (!isMobileUI) {
      treeScroll.addEventListener('keydown', (e) => this.onTreeKey(e));
      // 滑鼠點到某列（列有 tabindex，會取得焦點）→ roving 的那一格跟著換過去
      treeScroll.addEventListener('focusin', (e) => {
        const el = e.target;
        if (el && el.matches && el.matches(TREE_KB_SEL)) this.setTreeRoving(el);
      });
    }
    this._buildTree = () => {
    const folderColors = state.folderColors || {};
    const hiddenSet = new Set(state.hiddenFolders || []);
    const expanded = new Set(state.expandedFolders || []);
    // ★ 最愛捷徑（feature 3）：兩種模式都顯示在最上方
    this.renderFavorites(treeScroll);

    if (state.leftMode === 'tag') {
      this.renderTagTree(treeScroll);
    } else {
    // 根目錄列
    const rootRow = treeScroll.createDiv('gn-tnode');
    rootRow.style.setProperty('--gn-depth', '0');
    rootRow.toggleClass('gn-tsel', !this.path);
    // 根目錄不能展開 → 只用圖示欄的圖示，箭頭留空
    const rootSlot = makeIconSlot(rootRow);
    rootSlot.thumb.addClass('gn-tthumb-home');
    setIcon(rootSlot.thumb, 'home');   // 根目錄＝家（2026-07-18）
    rootRow.createSpan('gn-tname').setText(this.app.vault.getName());  // 動態 vault 名（原本寫死）
    rootRow.onclick = () => this.navigate('');
    this.wireMoveTarget(rootRow, '', 'gn-tmove');
    /* 桌機鍵盤（2026-11-24）：根目錄列也是樹的一列（樹的第一層、所有資料夾的父列）。
       data-gn-root 只給鍵盤導覽認列用；不要掛 data-gn-folder —— 多選與排序都不該算到它。 */
    if (!isMobileUI) {
      rootRow.dataset.gnRoot = '1';
      rootRow.setAttr('role', 'treeitem');
      rootRow.setAttr('aria-level', '1');
      rootRow.setAttr('aria-selected', String(!this.path));
    }

    // 遞迴建樹（每列：caret + 縮圖 + 名稱 + 數量）
    const buildLevel = (parentFolder, depth) => {
      const orderKey = parentFolder.path || '/';
      const fitems = subFolders(parentFolder).map((sub) =>
        ({ folder: sub, name: sub.name, count: folderFileCount(sub) }));
      const ordered = orderFolders(fitems, (state.folderOrder || {})[orderKey]);
      const visible = this.showHidden ? ordered : ordered.filter((it) => !hiddenSet.has(it.folder.path));

      for (const it of visible) {
        const hasKids = subFolders(it.folder).length > 0;
        const isOpen = expanded.has(it.folder.path);
        const isHidden = hiddenSet.has(it.folder.path);

        const row = treeScroll.createDiv('gn-tnode');
        row.tabIndex = 0;                            // 可取得鍵盤焦點（供 Enter 改名）；桌機建完樹後由 syncTreeRoving 改成只有一列是 0
        row.style.setProperty('--gn-depth', String(depth));
        if (depth > 1) row.addClass('gn-tchild');   // 巢狀 → 畫左側引導線
        row.dataset.path = it.folder.path;
        row.dataset.gnFolder = '1';   // 多選只認資料夾列（標籤列同樣有 data-path，見 folderRowEls）
        if (this.path === it.folder.path) {
          row.addClass('gn-tsel');
          // 剛用點擊選到這個資料夾 → 選後給它焦點，這樣按 Enter 就能改名
          if (this._focusTreeSel === it.folder.path) {
            this._focusTreeSel = null;
            setTimeout(() => { try { row.focus({ preventScroll: true }); } catch (e) {} }, 0);
          }
        }
        if (isHidden) row.addClass('gn-thidden');
        if (hasKids && isOpen) row.addClass('gn-topen');
        // 多選中的列：重畫後要還原勾選樣式，否則展開/收合一次選取就「看起來」消失了
        if (this.selFolders.has(it.folder.path)) row.addClass('gn-tmulti');
        /* 樹的語意（2026-11-24，桌機）。樹是扁平的一排 .gn-tnode（靠 --gn-depth 縮排），
           沒有巢狀的 group 容器 → 層級要用 aria-level 告訴輔助技術（根目錄列是第 1 層）。
           tabIndex 先維持 0，建完整棵樹後由 syncTreeRoving() 改成只有一列是 0。 */
        if (!isMobileUI) {
          row.setAttr('role', 'treeitem');
          row.setAttr('aria-level', String(depth + 1));
          row.setAttr('aria-selected', String(this.path === it.folder.path));
          if (hasKids) row.setAttr('aria-expanded', String(isOpen));
        }

        // 圖示欄：平常是資料夾圖示，hover 時換成箭頭（可展開的話）
        const { thumb, caret } = makeIconSlot(row);
        thumb.addClass('gn-tthumb-folder');   // folder class 保留：日後要再藏資料夾圖示用
        this.applyFolderThumb(thumb, it.folder.path, hasKids && isOpen);
        // 資料夾配色套在圖示上（2026-07-25 還原；07-20 曾因藏圖示改套在名稱文字）
        if (folderColors[it.folder.path]) thumb.style.color = paletteFor(it, folderColors).bg;

        if (hasKids) {
          row.addClass('gn-thaskids');   // CSS 靠它決定 hover 要不要換成箭頭
          // 固定用 chevron-right，展開狀態靠 CSS 轉 90°（換圖示無法做旋轉動畫）
          setIconCached(caret, 'chevron-right');
          // 綁在箭頭上：桌機的 caret 是 inset:0 撐滿整格 → 點整格都能展開；
          // 手機的 caret 只佔箭頭那一格 → 點資料夾圖示是「選取」，點箭頭才展開。
          caret.onclick = (e) => { e.stopPropagation(); this.toggleExpand(it.folder.path); };
        }

        const nameEl = row.createSpan('gn-tname');
        nameEl.setText(it.name);
        row.createSpan('gn-tcount').setText(String(it.count));
        // 排序模式：右側放把手。這一層只有它一個就不放 —— 沒有順序可調
        if (this.folderReorderMode && visible.length > 1) this.addReorderGrip(row);

        // 選取此資料夾後按 Enter → 原地變輸入框改名（macOS Finder 風格）
        row.onkeydown = (e) => {
          if (e.key !== 'Enter' || nameEl._editing) return;
          /* 只認列本身的 Enter（2026-11-24）。改名輸入框裡按 Enter 會冒泡到這裡，
             而名稱沒改時 finish() 已經同步把 _editing 清掉 → 以前會立刻又開一次改名框。 */
          if (e.target !== row || isImeKey(e)) return;
          e.preventDefault();
          /* 選取模式下 Enter ＝ 加減選，不是改名。點列已經是 toggle 了，
             鍵盤卻跑去改名會前後不一 —— 而且點一下列就會 focus 它，很容易誤按。 */
          if (this.folderSelMode) { this.toggleFolderSel(it.folder.path); return; }
          this.inlineRenameFolder(it.folder, nameEl);
        };

        // 點整列 = 只選取（右欄載入）；展開/收合交給箭頭
        row.onclick = (e) => {
          /* 排序模式：點列不做事。手指在把手附近放開很容易被當成點了這一列，
             手機上那會直接滑去右邊的卡片牆，排到一半畫面就跑了。
             （展開／收合的箭頭有自己的 onclick 且 stopPropagation，不受影響。） */
          if (this.folderReorderMode) { e.preventDefault(); return; }
          /* ── 多選優先（2026-08-18）──
             桌機用修飾鍵，手機用 folderSelMode（長按選單進入）。擺在最前面：
             一旦在多選，這一下就不該再導覽或觸發改名。 */
          if (this.folderSelMode || e.metaKey || e.ctrlKey) {
            e.preventDefault();
            this.toggleFolderSel(it.folder.path);
            return;
          }
          if (e.shiftKey && this.folderSelAnchor) {
            e.preventDefault();
            this.rangeFolderSel(this.folderSelAnchor, it.folder.path);
            return;
          }
          // 沒按修飾鍵的普通點擊 → 離開多選，回到單選導覽（比照 Finder）
          if (this.selFolders.size) this.clearFolderSel();

          /* 已選取的資料夾，再點一次「名稱」→ 原地改名（2026-08-01）。
             照 Finder 的慢速雙擊邏輯：第一下先選取，第二下才進編輯，
             所以不會犧牲「點名稱＝選取」這個最常用的動作。
             ⚠️ 手機不啟用：觸控要連續點同一個資料夾導覽很常見，
                容易誤觸；手機改名走長按選單的「重新命名」。 */
          if (!document.body.classList.contains('is-mobile')
              && this.path === it.folder.path
              && e.target === nameEl && !nameEl._editing) {
            e.preventDefault();
            this.inlineRenameFolder(it.folder, nameEl);
            return;
          }
          this.path = it.folder.path;
          state.lastPath = it.folder.path;
          this._focusTreeSel = it.folder.path;   // 選後聚焦此列，讓 Enter 能改名
          this._tagFilter = new Set();           // 換資料夾 → 清掉上一夾的標籤篩選
          this.plugin.saveState();
          this.render();
          this.gotoCardsMobile();
        };

        this.wireContextMenu(row, () => {
          if (this.folderReorderMode) return null;   // 排序模式中長按不開選單
          const menu = new Menu();
          /* ── 多選中：整個選單換成「對這批」的操作（2026-08-18）──
             選了 5 個資料夾卻跳出單一資料夾的改名/配色，會讓人搞不清楚要對誰動手。
             只有在這一列**確實在選取集裡**才切換；右鍵一個沒選到的列＝一般單選選單。 */
          if (this.selFolders.size > 1 && this.selFolders.has(it.folder.path)) {
            const n = this.selFolders.size;
            menu.addItem((i) => i.setTitle(t('Move {{n}} folders to…', { n })).setIcon('folder-input')
              .onClick(() => this.moveSelectedFolders()));
            menu.addSeparator();
            menu.addItem((i) => i.setTitle(t('Clear selection')).setIcon('x')
              .onClick(() => this.clearFolderSel()));
            return menu;
          }
          if (hasKids) {
            menu.addItem((i) => i.setTitle(isOpen ? t('Collapse') : t('Expand')).setIcon(isOpen ? 'chevron-down' : 'chevron-right')
              .onClick(() => this.toggleExpand(it.folder.path)));
          }
          /* 手機的多選入口。手機沒有 Cmd/Shift，不給這一項就完全進不了多選；
             桌機用修飾鍵更快，但也留著 —— 有人就是不想記快捷鍵。 */
          menu.addItem((i) => i.setTitle(t('Select multiple')).setIcon('check-check')
            .onClick(() => this.enterFolderSelMode(it.folder.path)));
          /* 手機的排序入口（2026-09-30）。桌機直接拖列就能排，不需要這一項；
             手機沒有拖放事件，得先進排序模式、用把手拖。 */
          if (document.body.classList.contains('is-mobile')) {
            menu.addItem((i) => i.setTitle(t('Reorder folders')).setIcon('arrow-up-down')
              .onClick(() => this.enterFolderReorderMode()));
          }
          menu.addItem((i) => {
            i.setTitle(t('Create here')).setIcon('file-plus');
            const sub = i.setSubmenu();
            sub.addItem((s) => s.setTitle(t('Folder')).setIcon('folder-plus').onClick(() => this.newFolder(it.folder)));
            sub.addSeparator();
            sub.addItem((s) => s.setTitle(t('Note')).setIcon('file-text').onClick(() => this.newFile(it.folder, 'md', '')));
            sub.addItem((s) => s.setTitle(t('Canvas')).setIcon('layout-dashboard').onClick(() => this.newFile(it.folder, 'canvas', '{}')));
            sub.addItem((s) => s.setTitle(t('Base')).setIcon('database').onClick(() => this.newFile(it.folder, 'base', 'views:\n  - type: table\n    name: Table\n')));
          });
          menu.addItem((i) => i.setTitle(t('Rename')).setIcon('pencil').onClick(() => this.inlineRenameFolder(it.folder, nameEl)));
          menu.addItem((i) => i.setTitle(t('Copy path')).setIcon('link').onClick(() => copyToClipboard(it.folder.path)));
          menu.addItem((i) => i.setTitle(t('Move to…')).setIcon('folder-input').onClick(() =>
            new FolderSuggest(this.app, (target) => this.moveItem(it.folder, target), it.folder.path).open()));
          // 自訂圖示（2026-08-11）：放在「顏色」旁邊，兩者都是這個資料夾的外觀設定
          menu.addItem((i) => i.setTitle(t('Change icon')).setIcon('shapes')
            .onClick(() => new IconPickerModal(
              this.app,
              (state.folderIcons || {})[it.folder.path] || '',
              (name) => this.setFolderIconChoice(it.folder.path, name),
              () => this.setFolderIconChoice(it.folder.path, null),
            ).open()));
          menu.addItem((i) => {
            i.setTitle(t('Color')).setIcon('palette');
            const sub = i.setSubmenu();
            const cur = folderColors[it.folder.path] || null;
            sub.addItem((s) => s.setTitle(t('Auto (by name)')).setChecked(!cur)
              .onClick(() => this.setFolderColor(it.folder.path, null)));
            PALETTE.forEach((p) => {
              sub.addItem((s) => {
                s.setTitle(t(p.label)).setIcon('circle').setChecked(cur === p.key)
                  .onClick(() => this.setFolderColor(it.folder.path, p.key));
                // 把圓點圖示塗成該顏色（取代原本的 emoji 色塊）
                try { if (s.iconEl) { s.iconEl.style.color = p.bg; s.iconEl.style.fill = p.bg; } } catch (e) {}
              });
            });
          });
          menu.addSeparator();
          // 加入最愛（feature 3）
          menu.addItem((i) => i.setTitle(this.isFavorite('folder', it.folder.path) ? t('Remove from favorites') : t('Add to favorites'))
            .setIcon('star').onClick(() => this.toggleFavorite('folder', it.folder.path)));
          // 顯示內文開關（feature 2）
          menu.addItem((i) => i.setTitle(t('Show text preview')).setIcon('text')
            .setChecked(!(state.noPreviewFolders || []).includes(it.folder.path))
            .onClick(() => this.toggleFolderPreview(it.folder.path)));
          menu.addSeparator();
          if (isHidden) {
            menu.addItem((i) => i.setTitle(t('Unhide')).setIcon('eye').onClick(() => this.setFolderHidden(it.folder.path, false)));
          } else {
            menu.addItem((i) => i.setTitle(t('Hide this folder')).setIcon('eye-off').onClick(() => this.setFolderHidden(it.folder.path, true)));
          }
          if (this.canReveal()) {
            menu.addItem((i) => i.setTitle(t('Reveal in system explorer')).setIcon('folder-open').onClick(() => this.revealInSystem(it.folder)));
          }
          menu.addSeparator();
          menu.addItem((i) => i.setTitle(t('Delete folder')).setIcon('trash').setWarning(true).onClick(() => this.confirmDelete(it.folder)));
          return menu;
        });

        // 拖曳：可拖；作為落點時分三區（上緣＝排前面、下緣＝排後面、中間＝移進去）
        row.setAttr('draggable', 'true');
        row.addEventListener('dragstart', (e) => {
          /* 拖的是「多選中的其中一個」→ 整批一起走（2026-08-18）。
             卡片牆早就這樣了（見 handleTreeDrop 開頭的 note 批次分支），
             資料夾卻只搬被拖的那一個 —— 選了一批卻不能直接拖走，多選等於半殘。
             paths 只在批次時存在，既有讀 d.path 的地方照舊運作。 */
          /* ⚠️ 條件要看 tops 的數量，不能看 selFolders.size —— 兩者常常不一樣。
             選了 A 和 A/b（Shift 範圍選很容易一次圈到父子），size 是 2 但 tops 只剩 [A]，
             那其實只是「搬一個資料夾」，卻會被當成批次而失去同層 before/after 排序，
             使用者只會看到插入線莫名其妙不出現了。 */
          const tops = this.selFolders.has(it.folder.path) ? this.topSelectedFolders() : [];
          const batch = tops.length > 1 ? tops : null;
          this.drag = { kind: 'folder', path: it.folder.path, paths: batch };
          if (batch) {
            // 整批都要看起來在動，只有被抓的那列變淡會像沒選到其他的
            for (const el of this.folderRowEls()) {
              if (this.selFolders.has(el.dataset.path)) el.addClass('gn-tdragging');
            }
          } else row.addClass('gn-tdragging');
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
        });
        row.addEventListener('dragend', () => {
          this.drag = null;
          // 批次拖曳會把 class 灑在多列上 → 一次清乾淨，不能只清自己這列
          for (const el of this.folderRowEls()) el.removeClass('gn-tdragging');
          row.removeClass('gn-tdragging');
          this.clearDropHints();
        });
        const clearHints = () => row.removeClass('gn-tmove', 'gn-tbefore', 'gn-tafter');
        row.addEventListener('dragover', (e) => {
          const d = this.drag;
          if (!d || d.path === it.folder.path) return;   // 拖自己不處理
          if (d.kind === 'fav') return;                  // 最愛排序只在最愛區內，不當搬移落點
          /* 整批拖曳時，落點若是「某個來源自己或它的子孫」→ 不能放。
             ⚠️ 不能只查 selFolders：落點可能是某個來源**底下沒被選取**的子資料夾。
                選 A（內含 A/x）和 C、拖到 A/x —— A/x 不在 selFolders，舊寫法會放行，
                結果 A 搬不進自己的子孫（被 moveItem 擋）、C 卻搬走了，
                一半如願一半沒動，還跳一條錯誤提示。改用前綴比對就同時涵蓋兩種。 */
          if (d.paths && d.paths.some((p) => it.folder.path === p || it.folder.path.startsWith(p + '/'))) return;
          /* 整批的來源全都已經在這一層了（例如從 P 底下選一批、又拖回 P）→
             放下去一件事也不會發生，不如連落點提示都不要亮。 */
          if (d.paths && d.paths.every((p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') === it.folder.path)) return;
          e.preventDefault();
          clearHints();
          if (d.kind === 'note') { row.addClass('gn-tmove'); return; }   // 筆記只能移入
          /* 整批只做「移入」，不做同層排序 —— 一次搬 5 個「排到第 3 個後面」
             沒有明確語意；只給 gn-tmove，使用者也就不會期待上下緣有插入線。 */
          if (d.paths) { row.addClass('gn-tmove'); return; }
          const r = row.getBoundingClientRect();
          const y = e.clientY - r.top;
          if (y < r.height * 0.30) row.addClass('gn-tbefore');
          else if (y > r.height * 0.70) row.addClass('gn-tafter');
          else row.addClass('gn-tmove');
        });
        row.addEventListener('dragleave', clearHints);
        row.addEventListener('drop', (e) => {
          e.preventDefault();
          const zone = row.hasClass('gn-tbefore') ? 'before'
            : row.hasClass('gn-tafter') ? 'after' : 'into';
          clearHints();
          this.handleTreeDrop(it.folder, zone);
        });

        if (hasKids && isOpen) buildLevel(it.folder, depth + 1);
      }
    };
    buildLevel(this.app.vault.getRoot(), 1);
    }
    /* 資料夾多選的收尾（2026-08-18）。標籤模式沒有資料夾列可選 → 整組清掉，
       否則切去標籤模式再切回來，操作條會掛著一批看不見的選取。
       ⚠️ 條件要連 folderSelMode 一起看，不能只看 selFolders.size：
          「進了選取模式又把選取一個個點掉」時 size 是 0 但模式還開著，
          走到 else 就會把 gn-tree-selmode 掛在標籤樹上 —— 每一列標籤右側長出選取圈、
          標籤筆數還被 CSS 藏掉。 */
    if (state.leftMode === 'tag') this.folderReorderMode = false;   // 標籤樹沒有資料夾可排
    if (state.leftMode === 'tag' && (this.selFolders.size || this.folderSelMode)) this.clearFolderSel();
    else { this.syncFolderSelMarks(); this.updateFolderSelBar(); }
    /* 桌機鍵盤：資料夾模式才是一棵 tree（標籤樹這次沒做鍵盤導覽，不掛角色以免誤導）。
       roving tabindex：整棵樹只有一列在 Tab 順序裡，見 syncTreeRoving。 */
    if (!isMobileUI) {
      if (state.leftMode === 'tag') treeScroll.removeAttribute('role');
      else { treeScroll.setAttr('role', 'tree'); this.syncTreeRoving(); }
    }
    this.restoreTreeScroll();   // 內容畫完 → 還原捲動位置（並解除上鎖）
    };
    this._buildTree();
    this.restoreTreeFocus(treeFocus);

    /* --- 右：搜尋結果 / 連結牆 / 標籤筆記 / 資料夾筆記牆 --- */
    this.renderMainContent(main);
    this.restoreMainScroll();   // 同一面牆重畫（拖曳搬移/檔案變動）→ 還原捲動位置，不跳回頂部
  }

  // 識別「目前右欄是哪一面牆」：換牆（換資料夾/標籤/搜尋詞）就不還原捲動，自然從頂部開始
  mainScrollKey() {
    if (this._searchQ) return 'search:' + this._searchQ;
    if (this.plugin.state.leftMode === 'tag') return 'tag:' + (this.plugin.state.activeTag || '');
    return 'folder:' + (this.path || '');
  }

  /* 「內容穩定後才定位」的共用機制（2026-08-05）。
     背景：分批渲染 + 圖片/內文延遲載入 → 內容高度是慢慢長出來的，
     一次設 scrollTop 到不了深處，卡片也可能還沒建出來。
     以前用兩套猜時間的做法：每 50ms 輪詢最多 2 秒（每次都寫 scrollTop 再讀 scrollHeight，
     一次強制版面重算）＋固定 400ms 再定位一次。

     改成事件驅動：在卡片牆上掛 ResizeObserver，只有「內容真的長高」時才再試一次。
     apply() 回傳 true = 已到位（解除監聽）。使用者自己動手捲、或逾時，也一律解除。 */
  settleScroll(apply, opts) {
    opts = opts || {};
    const main = this._main;
    if (!main || !main.isConnected) return;
    const target = main.querySelector('.gn-grid') || main;
    let done = false, ro = null, timer = 0;
    const stop = () => {
      if (done) return;
      done = true;
      if (ro) { try { ro.disconnect(); } catch (e) {} ro = null; }
      if (timer) { clearTimeout(timer); timer = 0; }
      main.removeEventListener('wheel', stop);
      main.removeEventListener('touchstart', stop);
    };
    const tick = () => {
      if (done) return;
      if (this._main !== main || !main.isConnected) { stop(); return; }
      let ok = false;
      try { ok = !!apply(); } catch (e) { ok = true; }
      if (ok) stop();
    };
    main.addEventListener('wheel', stop, { once: true, passive: true });
    main.addEventListener('touchstart', stop, { once: true, passive: true });
    try {
      ro = new ResizeObserver(tick);   // observe 當下會先觸發一次，等於第一次嘗試
      ro.observe(target);
    } catch (e) {}
    timer = window.setTimeout(stop, opts.timeout || 3000);
    requestAnimationFrame(tick);
    return stop;   // 呼叫端可以提前中止（例如同步定位要蓋掉還原捲動位置）
  }

  // 還原右欄卡片牆的捲動位置（同一面牆重畫時；換牆就不還原，自然從頂部開始）
  restoreMainScroll() {
    const saved = this._mainScrollSaved;
    const main = this._main;
    if (!saved || !main || !saved.top || saved.key !== this.mainScrollKey()) return;
    /* 記下 stop：同步定位（setActiveCard）要能把這個還原迴圈掐掉。
       兩者都在改同一個 scrollTop，同時跑的話後喊的不一定贏 —— 還原迴圈會持續重套。 */
    this._restoreStop = this.settleScroll(() => {
      main.scrollTop = saved.top;                       // 會被當下 scrollHeight 夾住，
      return Math.abs(main.scrollTop - saved.top) <= 4; // 順勢讓哨兵進視野、觸發補下一批
    });
  }

  // 右欄內容的分派。抽出來是為了讓搜尋打字時能「只重繪右欄」——
  // 若每次打字都跑整個 render()，輸入框會被重建 → 立刻失焦，根本沒法打字。
  renderMainContent(main) {
    if (this._barTitle) this._barTitle.empty();   // 各檢視自己填
    const state = this.plugin.state;
    /* ⚠️ 記下「**畫面上這面牆**」的身分（2026-08-11）。
       捲動位置的存檔以前是在 renderInner() 清空前臨時呼叫 mainScrollKey() 算的，
       但 syncToFile 的跨資料夾分支是**先改 this.path、才 render** →
       算出來的 key 是「新資料夾」，配上的卻是「舊牆」的 scrollTop
       → restoreMainScroll() 判定 key 相符，把舊牆的捲動位置還原到新牆上，
         而且它走 settleScroll，每次 grid 高度變動就重套、最長 3 秒
         → 同步定位剛捲到卡片就被拉回去，症狀是「到得了資料夾、到不了筆記」。
       改成在牆畫完的當下把身分存起來，存檔時用它，就不會再張冠李戴。 */
    if (this._searchQ) { this.renderSearchWall(main); this._mainWallKey = this.mainScrollKey(); return; }
    if (state.leftMode === 'tag') this.renderTagNotes(main);
    else this.renderNoteWall(main, this.folderAt(this.path));
    this._mainWallKey = this.mainScrollKey();
  }

  // 只重繪右欄（打字時用；搜尋列在 gn-root 底下，不會被清掉 → 保持焦點）
  rerenderMain() {
    if (!this._main) return;
    this._layout = this.effectiveLayout();
    this._main.empty();
    this.renderMainContent(this._main);
    this.reanchorHeadButtons();
  }

  /* 牆內表頭的按鈕會被 rerenderMain() 的 empty() 清掉。
     （標籤面板改成內嵌後已不靠這支 —— 它開合不重畫；留給日後掛在表頭的清單浮層。）
     浮層開著時必須把錨點換成新建的那一顆，否則：
       · closer 的 `anchor.contains(e.target)` 對不上 → 點按鈕會「先關再開」，看起來沒反應
       · 關閉時 markAnchorOpen 作用在已移除的節點 → 新按鈕永遠亮著
     典型觸發：在標籤浮層裡連點多個標籤篩選（每點一次就 rerenderMain 一次）。 */
  reanchorHeadButtons() {
    const swap = (cur, key) => {
      if (!cur || !this._main) return cur;
      const el = this._main.querySelector('.gn-head-btn[data-gnk="' + key + '"]');
      if (!el) return cur;
      el.addClass('has-active-menu');
      return el;
    };
    if (this._listAnchor) this._listAnchor = swap(this._listAnchor, this._listAnchor.getAttr('data-gnk'));
  }

  /* 只重繪右欄並保住捲動位置（釘選、排序、切換內文預覽等「只影響卡片牆」的小操作）。
     ⚠️ 這些操作以前一律走 render()：工具列＋左樹（每列 10+ 監聽器、DOMParser 解 SVG）
     ＋dock 全部重建，4000 檔下每次數百 ms，而且左樹捲動位置會跳。
     判準：改動的 state 只被 renderNoteWall / makeCard 讀到 → 用這支；
           會影響工具列或左樹 → 才需要 render() 或另外補 refreshTree()。 */
  rerenderMainKeepScroll() {
    if (!this._main) { this.render(); return; }
    // 與 renderInner 一致，一律用 _mainWallKey（畫面上那面牆的身分）。
    // 這條路徑 this.path 不會變、當場算也對，但兩處寫法一致才不會有人只改一邊。
    this._mainScrollSaved = { key: this._mainWallKey, top: this._main.scrollTop };
    this.rerenderMain();
    this.restoreMainScroll();
  }

  // 搜尋結果 → 卡牆。keepOrder=true 保住 BM25 相關性排名（不套日期排序）
  renderSearchWall(main) {
    const idx = this.plugin.search;
    if (!idx.ready) { main.createDiv('gn-empty').setText(t('Building index…')); return; }
    const hits = idx.search(this._searchQ, 0);          // 0 = 不設上限（卡牆本來就懶載入）
    const files = hits
      .filter((h) => this.showHidden || !this.plugin.isHiddenPath(h.path))   // 跳過隱藏資料夾（眼睛開啟時照常顯示）
      .map((h) => this.app.vault.getAbstractFileByPath(h.path))
      .filter((f) => f instanceof TFile);
    this.renderNoteWall(
      main, null, files,
      t('Search "{{q}}" · {{n}} results', { q: this._searchQ, n: files.length }),
      true,                                            // keepOrder
      t('No matching notes')
    );
  }


  // 建標籤索引：tag 路徑（含祖先前綴）→ 筆記集合；以及未標籤清單
  buildTagIndex() {
    // 快取：僅在 metadata/檔案異動後（_tagDirty）才重建，避免每次 render 全 vault 掃描
    if (this._tagIndexCache && !this._tagDirty) return this._tagIndexCache;
    const map = new Map();     // 'a/b' -> Set<TFile>
    const untagged = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      const tags = tagsOf(this.app.metadataCache.getFileCache(f));
      if (!tags.length) { untagged.push(f); continue; }
      const added = new Set();
      for (const t of tags) {
        const clean = String(t).replace(/^#/, '');
        let acc = '';
        for (const seg of clean.split('/')) {
          acc = acc ? acc + '/' + seg : seg;
          if (added.has(acc)) continue;
          added.add(acc);
          if (!map.has(acc)) map.set(acc, new Set());
          map.get(acc).add(f);
        }
      }
    }
    this._tagDirty = false;
    this._tagIndexCache = { map, untagged };
    return this._tagIndexCache;
  }

  toggleTag(path) {
    const set = new Set(this.plugin.state.expandedTags || []);
    if (set.has(path)) set.delete(path); else set.add(path);
    this.plugin.state.expandedTags = [...set];
    this.plugin.saveState();
    this.refreshTree();
  }

  // 拖卡片到標籤列：把標籤寫進筆記 frontmatter（2026-07-19）。
  // processFrontMatter 是官方 API——沒有 frontmatter 會自動建立、tags 字串/陣列格式都處理。
  async addTagToNote(file, tag) {
    try {
      let added = false;
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        let tags = fm.tags;
        if (!tags) tags = [];
        else if (typeof tags === 'string') tags = tags.split(/[,\s]+/).filter(Boolean);
        else tags = [...tags];
        const clean = tags.map((x) => String(x).replace(/^#/, ''));
        if (!clean.includes(tag)) { clean.push(tag); added = true; }
        fm.tags = clean;
      });
      new Notice(added
        ? t('Added #{{tag}} to "{{name}}"', { tag, name: file.basename })
        : t('"{{name}}" already has #{{tag}}', { tag, name: file.basename }));
      // metadata 變動會自動觸發 tag 索引失效與重畫（markTagDirty + refreshViews）
    } catch (e) {
      new Notice(t('Failed to add tag: {{msg}}', { msg: e && e.message ? e.message : e }));
    }
  }

  // 標籤改名/合併核心（2026-07-19）：把 oldPath（含子孫如 old/xxx）改成 newPath。
  // 逐筆走 processFrontMatter；內文的 #標籤由 renameTagInBody 處理（2026-08-01 起）；回傳更新筆數。
  /* 2026-11-24：順序改成「先改內文、再改 frontmatter」。
       內文替換靠 metadataCache 記下的字元偏移量；以前先跑 processFrontMatter，
       frontmatter 長度一變（例如 tags 字串 → 陣列、標籤名變長），偏移量整段位移，
       renameTagInBody 的比對就失敗、整篇被跳過。內文先改則 frontmatter 還沒動，偏移量仍然準。
     「已更新」改成以檔案為單位去重：同一篇內文與 frontmatter 都有改，以前會被算兩次。 */
  async renameTag(oldPath, newPath, silent) {
    const idx = this.buildTagIndex();
    const files = [...(idx.map.get(oldPath) || [])];
    // 內文的 #標籤（frontmatter 以外）——必須在 processFrontMatter 之前做，理由見上
    const body = await this.renameTagInBody(oldPath, newPath, files);
    const touchedPaths = new Set(body.changedPaths || []);
    for (const p of files) {
      const f = asFile(this.app, p);
      if (!(f instanceof TFile)) continue;
      try {
        let touched = false;
        await this.app.fileManager.processFrontMatter(f, (fm) => {
          let tags = fm.tags;
          if (!tags) return;
          if (typeof tags === 'string') tags = tags.split(/[,\s]+/).filter(Boolean);
          else tags = [...tags];
          const next = tags.map((x) => {
            const c = String(x).replace(/^#/, '');
            if (c === oldPath) { touched = true; return newPath; }
            if (c.startsWith(oldPath + '/')) { touched = true; return newPath + c.slice(oldPath.length); }
            return c;
          });
          if (touched) fm.tags = [...new Set(next)];   // 合併撞名時去重
        });
        if (touched) touchedPaths.add(f.path);
      } catch (e) {}
    }
    const changed = touchedPaths.size;

    if (!silent) {
      new Notice(t('Renamed #{{old}} → #{{new}} in {{n}} note(s)', { old: oldPath, new: newPath, n: changed }));
      // 快取過期而跳過的檔案要講出來，不然使用者會以為全部改完了
      if (body.skipped) new Notice(t('Skipped {{n}} note(s) — reopen them and try again', { n: body.skipped }), 6000);
    }
    return changed;
  }

  /* 改寫內文裡的 #標籤（2026-08-01）
     ⚠️ 刻意**不用正則**掃文字。內文的 # 有太多陷阱：程式碼區塊裡的註解、
        網址的 #fragment、Markdown 標題、以及 #life 會誤中 #lifestyle 的前綴問題。
        改用 metadataCache 的 cache.tags —— 它已經是 Obsidian 解析器的結果，
        帶精確的字元偏移量，上面那些情況全都不在裡面。

     ⚠️ 偏移量來自「上次解析時」的內容。若檔案在那之後被改過，位置就不準了 →
        替換前先比對該位置的字串是否真的等於預期的標籤，不符就**整個檔案跳過**
        並回報，寧可少改也不要改壞內容。 */
  async renameTagInBody(oldPath, newPath, files) {
    let changed = 0, skipped = 0;
    const changedPaths = [];      // 2026-11-24：給 renameTag 以檔案為單位去重計數
    for (const p of files) {
      const f = asFile(this.app, p);
      if (!(f instanceof TFile)) continue;
      const cache = this.app.metadataCache.getFileCache(f) || {};
      const hits = (cache.tags || []).filter((x) => {
        const c = String(x.tag || '').replace(/^#/, '');
        return c === oldPath || c.startsWith(oldPath + '/');
      });
      if (!hits.length) continue;

      // 由後往前替換，前面的偏移量才不會被位移影響
      const ordered = [...hits].sort((a, b) => b.position.start.offset - a.position.start.offset);
      const rewrite = (data) => {
        let out = data;
        for (const h of ordered) {
          const st = h.position.start.offset, en = h.position.end.offset;
          if (out.slice(st, en) !== h.tag) return null;   // 快取過期
          const c = h.tag.replace(/^#/, '');
          const next = '#' + (c === oldPath ? newPath : newPath + c.slice(oldPath.length));
          out = out.slice(0, st) + next + out.slice(en);
        }
        return out;
      };

      try {
        let ok = true;
        if (this.app.vault.process) {
          await this.app.vault.process(f, (data) => { const r = rewrite(data); if (r === null) { ok = false; return data; } return r; });
        } else {
          const data = await this.app.vault.read(f);
          const r = rewrite(data);
          if (r === null) ok = false; else await this.app.vault.modify(f, r);
        }
        if (ok) { changed++; changedPaths.push(f.path); } else skipped++;
      } catch (e) { skipped++; }
    }
    return { changed, skipped, changedPaths };
  }

  // 標籤刪除（2026-07-19）：從所有筆記的 frontmatter 移除該標籤（含子孫）。內文行內標籤不動。
  async deleteTag(tagPath) {
    const idx = this.buildTagIndex();
    const files = [...(idx.map.get(tagPath) || [])];
    let changed = 0;
    for (const p of files) {
      const f = asFile(this.app, p);
      if (!(f instanceof TFile)) continue;
      try {
        let touched = false;
        await this.app.fileManager.processFrontMatter(f, (fm) => {
          let tags = fm.tags;
          if (!tags) return;
          if (typeof tags === 'string') tags = tags.split(/[,\s]+/).filter(Boolean);
          else tags = [...tags];
          const clean = tags.map((x) => String(x).replace(/^#/, ''));
          const next = clean.filter((c) => c !== tagPath && !c.startsWith(tagPath + '/'));
          if (next.length !== clean.length) { touched = true; fm.tags = next; }
        });
        if (touched) changed++;
      } catch (e) {}
    }
    new Notice(t('Deleted #{{tag}} from {{n}} note(s)', { tag: tagPath, n: changed }));
    if (this.plugin.state.activeTag === tagPath) { this.plugin.state.activeTag = ''; this.plugin.saveState(); }
    this.render();
  }

  // 卡片右鍵「移除 #tag」：從 frontmatter tags 拿掉（2026-07-19）。
  // 限制：標籤若寫在內文（#inline）不動筆記內文，改用 Notice 明講，不做危險的內文改寫。
  async removeTagFromNote(file, tag) {
    try {
      let removed = false;
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        let tags = fm.tags;
        if (!tags) return;
        if (typeof tags === 'string') tags = tags.split(/[,\s]+/).filter(Boolean);
        else tags = [...tags];
        const clean = tags.map((x) => String(x).replace(/^#/, ''));
        const next = clean.filter((x) => x !== tag);
        if (next.length !== clean.length) { removed = true; fm.tags = next; }
      });
      new Notice(removed
        ? t('Removed #{{tag}} from "{{name}}"', { tag, name: file.basename })
        : t('#{{tag}} is not in frontmatter (it may be an inline tag in the note body)', { tag }));
    } catch (e) {
      new Notice(t('Failed to remove tag: {{msg}}', { msg: e && e.message ? e.message : e }));
    }
  }

  // 左側：巢狀標籤樹（Bear 風）+ 未標籤
  renderTagTree(container) {
    const idx = this.buildTagIndex();
    this._tagIndex = idx;
    const { map, untagged } = idx;
    const expanded = new Set(this.plugin.state.expandedTags || []);
    const activeTag = this.plugin.state.activeTag;

    // 由 map 的路徑建巢狀樹
    const nodeMap = new Map();
    const roots = [];
    const getNode = (path) => {
      if (nodeMap.has(path)) return nodeMap.get(path);
      const parts = path.split('/');
      const node = { path, name: parts[parts.length - 1], children: [], count: map.has(path) ? map.get(path).size : 0 };
      nodeMap.set(path, node);
      if (parts.length === 1) roots.push(node);
      else getNode(parts.slice(0, -1).join('/')).children.push(node);
      return node;
    };
    [...map.keys()].sort().forEach((p) => getNode(p));

    const byName = (a, b) => cmpZhHant(a.name, b.name);
    const renderNode = (node, depth) => {
      const hasKids = node.children.length > 0;
      const isOpen = expanded.has(node.path);
      const row = container.createDiv('gn-tnode');
      row.style.setProperty('--gn-depth', String(depth));
      if (depth > 1) row.addClass('gn-tchild');
      if (activeTag === node.path) row.addClass('gn-tsel');
      // data-path + gn-topen：讓標籤樹也吃到 treePlay() 的展開/收合與箭頭旋轉動畫
      // （兩棵樹不會同時顯示，所以 path 不會跟資料夾撞）
      row.dataset.path = 'tag:' + node.path;
      if (hasKids && isOpen) row.addClass('gn-topen');
      // 圖示欄：平常是 #，hover 時換成箭頭（與資料夾樹同一套行為）
      const { thumb, caret } = makeIconSlot(row);
      setIconCached(thumb, 'hash');
      if (hasKids) {
        row.addClass('gn-thaskids');
        setIconCached(caret, 'chevron-right');   // 展開狀態靠 CSS 轉 90°
        caret.onclick = (e) => { e.stopPropagation(); this.toggleTag(node.path); };
      }
      row.createSpan('gn-tname').setText(node.name);
      row.createSpan('gn-tcount').setText(String(node.count));
      if (this._tagSel && this._tagSel.has(node.path)) row.addClass('gn-tmsel');
      row.onclick = (e) => {
        // Cmd/Ctrl+點 → 複選標籤（合併用，記憶體狀態）
        if (e.metaKey || e.ctrlKey) {
          this._tagSel = this._tagSel || new Set();
          if (this._tagSel.has(node.path)) this._tagSel.delete(node.path);
          else this._tagSel.add(node.path);
          row.toggleClass('gn-tmsel', this._tagSel.has(node.path));
          return;
        }
        this._tagSel = new Set();   // 一般點擊清空複選
        this.plugin.state.activeTag = node.path;
        this.plugin.saveState();
        this.render();
        this.gotoCardsMobile();
      };
      // 右鍵：重新命名 / 合併（2026-07-19）
      this.wireContextMenu(row, () => {
        const menu = new Menu();
        const sel = [...(this._tagSel || new Set())];
        if (sel.includes(node.path) && sel.length > 1) {
          menu.addItem((i) => i.setTitle(t('Merge {{n}} tags into…', { n: sel.length })).setIcon('combine')
            .onClick(() => {
              new InputModal(this.app, t('Merge tags into'), node.path, async (name) => {
                const target = String(name || '').trim().replace(/^#/, '');
                if (!target) return;
                // 父子同選時只處理最上層（父改名已涵蓋子孫）
                const tops = sel.filter((p) => !sel.some((q) => q !== p && p.startsWith(q + '/')));
                let total = 0;
                for (const p of tops) { if (p !== target) total += await this.renameTag(p, target, true); }
                new Notice(t('Merged into #{{tag}} ({{n}} notes updated)', { tag: target, n: total }));
                this._tagSel = new Set();
                this.plugin.state.activeTag = target;
                this.plugin.saveState();
                this.render();
              }, t('Merge')).open();
            }));
        }
        menu.addItem((i) => i.setTitle(t('Delete tag')).setIcon('trash').setWarning(true).onClick(() => {
          new ConfirmModal(this.app,
            t('Remove #{{tag}} (and its sub-tags) from all notes?', { tag: node.path }),
            () => this.deleteTag(node.path)).open();
        }));
        menu.addItem((i) => i.setTitle(t('Rename tag')).setIcon('pencil').onClick(() => {
          new InputModal(this.app, t('Rename tag'), node.path, async (name) => {
            const target = String(name || '').trim().replace(/^#/, '');
            if (!target || target === node.path) return;
            await this.renameTag(node.path, target);
            if (this.plugin.state.activeTag === node.path) this.plugin.state.activeTag = target;
            this.plugin.saveState();
            this.render();
          }, t('Rename')).open();
        }));
        return menu;
      });
      // 拖卡片到標籤列 → 幫該筆記加上這個標籤（2026-07-19；待辦清單項目）
      row.addEventListener('dragover', (e) => {
        const d = this.drag;
        if (!d || d.kind !== 'note') return;
        e.preventDefault();
        row.addClass('gn-tmove');
      });
      row.addEventListener('dragleave', () => row.removeClass('gn-tmove'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.removeClass('gn-tmove');
        const d = this.drag;
        if (!d || d.kind !== 'note') return;
        const f = this.app.vault.getAbstractFileByPath(d.path);
        if (f instanceof TFile) this.addTagToNote(f, node.path);
      });
      if (hasKids && isOpen) node.children.slice().sort(byName).forEach((c) => renderNode(c, depth + 1));
    };
    roots.sort(byName).forEach((n) => renderNode(n, 1));

    // 未標籤
    const uRow = container.createDiv('gn-tnode');
    uRow.style.setProperty('--gn-depth', '1');
    if (activeTag === '__untagged__') uRow.addClass('gn-tsel');
    // 未標籤不能展開 → 只用圖示欄的圖示
    setIcon(makeIconSlot(uRow).thumb, 'file-question');
    uRow.createSpan('gn-tname').setText(t('Untagged'));
    uRow.createSpan('gn-tcount').setText(String(untagged.length));
    uRow.onclick = () => { this.plugin.state.activeTag = '__untagged__'; this.plugin.saveState(); this.render(); this.gotoCardsMobile(); };
  }

  // 右側：目前選中標籤的筆記
  renderTagNotes(container) {
    const idx = this._tagIndex || this.buildTagIndex();
    const tag = this.plugin.state.activeTag;
    let files, head;
    if (tag === '__untagged__') { files = idx.untagged; head = t('Untagged'); }
    else if (tag && idx.map.has(tag)) { files = [...idx.map.get(tag)]; head = '#' + tag; }
    else { const h = container.createDiv('gn-main-head'); h.createSpan({ cls: 'gn-bar-title-text', text: t('Tags') }); this.addPaneBack(h); container.createDiv('gn-empty').setText(t('Pick a tag on the left')); return; }
    this.renderNoteWall(container, null, files, head);
  }

  /* ===== 多選 ===== */
  toggleSel(path) {
    if (this.selected.has(path)) this.selected.delete(path); else this.selected.add(path);
    for (const el of this.cardElsFor(path)) el.toggleClass('gn-card-selected', this.selected.has(path));
    this.updateSelBar();
  }
  rangeSel(a, b) {
    const order = this._cardOrder || [];
    let ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia < 0 || ib < 0) return;
    if (ia > ib) { const t = ia; ia = ib; ib = t; }
    for (let i = ia; i <= ib; i++) {
      this.selected.add(order[i]);
      for (const el of this.cardElsFor(order[i])) el.addClass('gn-card-selected');
    }
    this.updateSelBar();
  }
  selectAll() {
    for (const p of (this._cardOrder || [])) {
      this.selected.add(p);
      for (const el of this.cardElsFor(p)) el.addClass('gn-card-selected');
    }
    this.updateSelBar();
  }
  clearSel() {
    for (const p of this.selected) {
      for (const el of this.cardElsFor(p)) el.removeClass('gn-card-selected');
    }
    this.selected.clear();
    this.selAnchor = null;
    this.updateSelBar();
  }
  updateSelBar() {
    const bar = this._selBar;
    if (!bar) return;
    bar.empty();
    const n = this.selected.size;
    if (!n) { bar.style.display = 'none'; return; }
    bar.style.display = '';
    bar.createSpan('gn-selbar-count').setText(t('{{n}} selected', { n }));
    const mk = (label, icon, fn, warn) => {
      const b = bar.createDiv('gn-selbar-btn' + (warn ? ' gn-selbar-warn' : ''));
      setIcon(b, icon); b.setAttr('title', label);
      b.onclick = (e) => { e.stopPropagation(); fn(e); };
    };
    mk(t('Select all'), 'check-check', () => this.selectAll());
    mk(t('Copy wiki links (one per line)'), 'link', () => this.copySelectedLinks());
    mk(t('Move to…'), 'folder-input', () => this.moveSelected());
    mk(t('Delete'), 'trash', () => this.deleteSelected(), true);
    mk(t('Clear selection'), 'x', () => this.clearSel());
  }

  /* ===== 資料夾多選（2026-08-18）=====
     進入方式分兩套，因為手機沒有輔助鍵：
       桌機：Cmd/Ctrl+點列 ＝ 加減選，Shift+點列 ＝ 從錨點到這裡整段選
       手機：長按選單 →「選取多個」進入 folderSelMode，之後點整列就是加減選
     兩套共用同一組 selFolders 與同一條底部操作條。 */

  /* 樹上所有「資料夾列」的元素。
     ⚠️ 不能用 [data-path] 認 —— **標籤列也有 data-path**（值是 'tag:' + 標籤路徑），
        會被一起抓進來，範圍選的順序因此混入標籤列。最愛列則是沒有 data-path 才逃過。
        改用 buildLevel 專門掛的 data-gn-folder，意圖明確也不必去猜前綴。 */
  folderRowEls() {
    return this._treeScroll ? this._treeScroll.querySelectorAll('.gn-tnode[data-gn-folder]') : [];
  }
  // 依 selFolders 重刷列的選取樣式（不重畫整棵樹）
  syncFolderSelMarks() {
    for (const el of this.folderRowEls()) {
      el.toggleClass('gn-tmulti', this.selFolders.has(el.dataset.path));
    }
    // 選取模式的勾選圈是 CSS 靠這個 class 開的（手機）
    if (this._tree) {
      this._tree.toggleClass('gn-tree-selmode', this.folderSelMode);
      this._tree.toggleClass('gn-tree-reorder', this.folderReorderMode);
    }
  }
  toggleFolderSel(path) {
    if (this.selFolders.has(path)) this.selFolders.delete(path);
    else { this.selFolders.add(path); this.folderSelAnchor = path; }
    this.syncFolderSelMarks();
    this.updateFolderSelBar();
  }
  /* 範圍選：照「畫面上看到的順序」，也就是 buildLevel 遞迴展開後的實際列序。
     用 DOM 現況當順序來源，就不必另外維護一份跟展開/隱藏狀態同步的陣列。 */
  rangeFolderSel(a, b) {
    const order = [...this.folderRowEls()].map((el) => el.dataset.path);
    let ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia < 0 || ib < 0) return;
    if (ia > ib) { const tmp = ia; ia = ib; ib = tmp; }
    for (let i = ia; i <= ib; i++) this.selFolders.add(order[i]);
    this.syncFolderSelMarks();
    this.updateFolderSelBar();
  }
  clearFolderSel() {
    this.selFolders.clear();
    this.folderSelAnchor = null;
    this.folderSelMode = false;
    this.syncFolderSelMarks();
    this.updateFolderSelBar();
  }
  // 手機：從長按選單進入選取模式，並把被長按的那個先選起來
  enterFolderSelMode(path) {
    // 與排序模式互斥；把手是建樹時才放的，所以要重畫左樹把它們收掉
    const wasReorder = this.folderReorderMode;
    this.folderReorderMode = false;
    this.folderSelMode = true;
    if (path) { this.selFolders.add(path); this.folderSelAnchor = path; }
    if (wasReorder) { this.refreshTree(); return; }   // 建樹收尾會同步樣式與操作條
    this.syncFolderSelMarks();
    this.updateFolderSelBar();
  }

  /* ===== 手機：資料夾排序模式（2026-09-30）=====
     順序存在 state.folderOrder，和桌機拖放排序是同一份（reorderSibling 共用），
     經 data.json 同步到其他裝置（合併規則見 statesync.js）。 */
  enterFolderReorderMode() {
    if (this.plugin.state.leftMode === 'tag') return;
    this.selFolders.clear();
    this.folderSelAnchor = null;
    this.folderSelMode = false;
    this.folderReorderMode = true;
    this.refreshTree();   // 把手在建樹時才放上去
  }
  exitFolderReorderMode() {
    if (!this.folderReorderMode) return;
    this.folderReorderMode = false;
    this.refreshTree();
  }
  // 在資料夾列右側放一顆把手，按住就開始拖這一列
  addReorderGrip(row) {
    const grip = row.createSpan('gn-tgrip');
    setIconCached(grip, 'menu');   // 三條橫線：iOS 清單排序的慣用把手
    grip.setAttr('aria-label', t('Drag to reorder'));
    /* 觸控事件到此為止，不往上冒：
         • 列的長按計時器（wireContextMenu）不會啟動
         • 手機左右滑換欄的手勢（掛在外層 split 上）不會把這次拖曳當成橫滑
       真正的拖曳走 pointer 事件，與這裡互不影響。 */
    const stop = (e) => e.stopPropagation();
    grip.addEventListener('touchstart', stop, { passive: true });
    grip.addEventListener('touchmove', stop, { passive: true });
    grip.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); });
    grip.addEventListener('contextmenu', (e) => { e.stopPropagation(); e.preventDefault(); });
    grip.addEventListener('pointerdown', (e) => {
      if (e.button) return;   // 只認主鍵／觸控
      e.preventDefault();
      e.stopPropagation();
      this._treeReordering = true;   // 先設：startReorderDrag 裡同步發生的事也要擋得到
      const started = startReorderDrag({
        event: e,
        row,
        scroller: this._treeScroll,
        rows: () => this.folderRowEls(),
        onDrop: (dragged, target, zone) => this.commitReorderDrop(row, dragged, target, zone),
        onEnd: () => this.endTreeReorder(),
      });
      if (!started) { this._treeReordering = false; return; }   // 沒開始就不會有 onEnd
      if (navigator.vibrate) { try { navigator.vibrate(10); } catch (er) {} }
    });
  }
  /* 手機排序拖曳結束（放開、取消、把手被移出畫面都會走到，見 treereorder.js 的 onEnd）。
     commitReorderDrop 已經在這之前跑完（它自己的 refreshTree 不受旗標影響），
     這裡只負責把拖曳期間被延後的重畫補回來：
       • 同步定位 → syncToFile 照常處理（它自己會延到下一幀才重畫）
       • 整頁重畫 → 走 refreshViews 的 150ms 去抖，順便讓放開時那 170ms 的落位動畫先播完 */
  endTreeReorder() {
    this._treeReordering = false;
    const d = this._reorderDeferred;
    this._reorderDeferred = null;
    if (!d) return;
    if (d.file) this.syncToFile(d.file);
    if (d.render) this.plugin.refreshViews();
  }
  /* 把手放開 → 寫入新順序。
     reorderSibling 會重畫整棵樹，treePlay 再讓每一列「從重畫前的版面位置」滑到新位置。
     但拖曳途中的位置全是靠 transform 做出來的（被拖的浮在手指底下、其他列已經讓好位），
     版面位置其實都沒變 —— 照一般動畫播，整批會先跳回原位再滑一次。
     所以：取消這一輪的滑動（其他列本來就已經在新位置上了），
     只讓被拖的那一組從手指放開的地方滑進它的新位置。 */
  commitReorderDrop(row, draggedPath, targetPath, zone) {
    const item = this.app.vault.getAbstractFileByPath(draggedPath);
    const target = this.app.vault.getAbstractFileByPath(targetPath);
    if (!(item instanceof TFolder) || !(target instanceof TFolder)) return;
    const parent = item.parent || this.app.vault.getRoot();
    // 只做同層排序；兩者不同層就不動（樹在拖曳途中被別的事件重畫過才會發生）
    if ((target.parent || this.app.vault.getRoot()) !== parent) return;
    const fromTop = row.getBoundingClientRect().top;   // 含 transform：它「看起來」在哪
    this.reorderSibling(parent, parent.path || '/', draggedPath, targetPath, zone);
    const rows = [...this.folderRowEls()];
    for (const el of rows) for (const a of el.getAnimations()) a.cancel();
    if (!this.motionOk()) return;
    const now = rows.find((el) => el.dataset.path === draggedPath);
    if (!now) return;
    const dy = fromTop - now.getBoundingClientRect().top;
    if (!dy) return;
    for (const el of rows) {
      if (el !== now && !el.dataset.path.startsWith(draggedPath + '/')) continue;   // 展開的子列一起
      el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }],
        { duration: 170, easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
  }
  /* 只留「最上層」的選取項：選了 a 又選了 a/b 時，搬走 a 之後 a/b 早就跟著走了，
     再對 a/b 動手只會找不到檔案而報錯。 */
  topSelectedFolders() {
    const paths = [...this.selFolders];
    return paths.filter((p) => !paths.some((q) => q !== p && p.startsWith(q + '/')));
  }
  /* 把一批資料夾搬進 targetFolder。選單的「移動到…」與**整批拖曳**共用同一條路。 */
  async moveFolderBatch(paths, targetFolder) {
    let ok = 0, skipped = 0;
    for (const p of paths) {
      const f = this.app.vault.getAbstractFileByPath(p);
      // silent：逐一報會洗版，搬成幾個、略過幾個統一在最後彙總
      if (f instanceof TFolder && await this.moveItem(f, targetFolder, true)) ok++; else skipped++;
    }
    this.clearFolderSel();
    this.render();
    this.reportBatchMove(ok, skipped);
    return ok;
  }
  moveSelectedFolders() {
    const tops = this.topSelectedFolders();
    if (!tops.length) return;
    // 目的地不能是被搬的任何一夾自己或其子孫 → 一次排除全部來源
    new FolderSuggest(this.app, (target) => this.moveFolderBatch(tops, target), tops).open();
  }
  /* 左欄底部的操作條。桌機手機共用同一條 —— 手機沒有 hover，
     選取狀態必須有常駐的表達方式，不能只靠列的樣式。 */
  updateFolderSelBar() {
    const bar = this._folderSelBar;
    if (!bar) return;
    bar.empty();
    /* 排序模式共用這一條，但只放一顆「完成」（使用者要求不要提示文字，2026-09-30）。
       列上的把手已經說明了怎麼操作；這裡只需要給模式一個常駐的出口。
       gn-tselbar-solo：按鈕撐滿整條，寬度同左欄。 */
    bar.toggleClass('gn-tselbar-solo', this.folderReorderMode);
    if (this.folderReorderMode) {
      bar.style.display = '';
      // 寫出「完成」兩個字，不用圖示：這是離開模式的唯一出口，要一眼認得出來
      const done = bar.createDiv('gn-tselbar-btn gn-tselbar-done');
      done.setText(t('Done'));
      done.onclick = (e) => { e.stopPropagation(); this.exitFolderReorderMode(); };
      return;
    }
    const n = this.selFolders.size;
    /* ⚠️ 選取模式下就算一個都沒選也要留著這條（2026-08-18）。
       手機是從長按選單進入選取模式的，退出的唯一出口就在這條上 ——
       照「沒選就隱藏」處理的話，使用者把選取一個個點掉之後，
       畫面還停在選取模式（每列都掛著圈），卻再也找不到地方離開。 */
    if (!n && !this.folderSelMode) { bar.style.display = 'none'; return; }
    bar.style.display = '';
    bar.createSpan('gn-tselbar-count').setText(t('{{n}} selected', { n }));
    const mk = (label, icon, fn) => {
      const b = bar.createDiv('gn-tselbar-btn');
      setIcon(b, icon);
      b.setAttr('title', label);
      b.setAttr('aria-label', label);
      b.onclick = (e) => { e.stopPropagation(); fn(e); };
    };
    if (n) mk(t('Move to…'), 'folder-input', () => this.moveSelectedFolders());
    // 選取模式下這顆是「完成」（退出模式），一般多選下是「清除選取」——同一顆鈕，語意隨情境
    mk(this.folderSelMode ? t('Done') : t('Clear selection'),
      this.folderSelMode ? 'check' : 'x',
      () => this.clearFolderSel());
  }

  // 批次選取 → 複製成 wiki 連結清單，一行一個 [[連結]]
  // 順序照卡片牆的排列（不是點選順序）；連結文字用 fileToLinktext，同名檔會自動帶上路徑避免撞名
  copySelectedLinks() {
    const order = (this._cardOrder || []).filter((p) => this.selected.has(p));
    const paths = order.length ? order : [...this.selected];
    const lines = [];
    for (const p of paths) {
      const f = asFile(this.app, p);
      if (!(f instanceof TFile)) continue;
      const link = this.app.metadataCache.fileToLinktext(f, '', true);
      lines.push('[[' + link + ']]');
    }
    if (!lines.length) { new Notice(t('Nothing to copy')); return; }
    copyToClipboard(lines.join('\n'), t('{{n}} wiki links', { n: lines.length }));
  }
  moveSelected() {
    const paths = [...this.selected];
    new FolderSuggest(this.app, async (target) => {
      for (const p of paths) {
        const f = asFile(this.app, p);
        if (f) await this.moveItem(f, target);
      }
      this.selected.clear();
      this.render();
    }).open();
  }
  async deleteSelected() {
    const paths = [...this.selected];
    // 連同孤兒附件（2026-07-20，比照單筆刪除）：確認視窗多一個勾選項（預設勾）
    // 2026-11-24：改走 collectOrphans，封面純路徑與 canvas 的引用也算；無法確定時預設不勾
    const { orphans, uncertain } = await this.collectOrphans((refs) => this.orphanAttachmentsOfMany(paths, refs));
    const extra = orphans.length ? {
      label: t('Also delete {{n}} attachment(s) not referenced by any other note', { n: orphans.length })
        + (uncertain ? ' ' + t('(some references could not be verified)') : ''),
      items: orphans.map((f) => f.path),
      checked: !uncertain,
    } : null;
    new ConfirmModal(this.app, t('Delete the {{n}} selected items? (moves to trash)', { n: paths.length }), async (withExtra) => {
      for (const p of paths) {
        const f = asFile(this.app, p);
        if (f) { try { await this.app.fileManager.trashFile(f); } catch (e) {} }
      }
      let n = 0;
      if (withExtra) {
        for (const f of orphans) { try { await this.app.fileManager.trashFile(f); n++; } catch (e) {} }
      }
      this.selected.clear();
      this.render();
      new Notice(n
        ? t('Moved {{c}} items to trash (+{{n}} attachments)', { c: paths.length, n })
        : t('Moved {{c}} items to trash', { c: paths.length }));
    }, extra).open();
  }


  /* ===== 卡片牆基礎：資料夾牆 / 標籤牆 / 連結牆 共用 ===== */

  // 重置一面牆的共用狀態（瀑布流、多選、延遲載入觀察器、動作列）
  beginWall(container) {
    for (const m of (this._masonries || [])) { try { m.destroy(); } catch (e) {} }
    this._masonries = [];
    for (const v of (this._virtuals || [])) { try { v.destroyAll(); } catch (e) {} }
    this._virtuals = [];
    this._chunkDrawers = [];   // 分批渲染的「補畫到某張卡」函式，與上面兩者同生命週期

    /* 換頁/重畫 → 丟掉還沒開工的縮圖任務。
       使用者已經捲走了，繼續做只會排擠新畫面該做的那幾張
       （正在解碼中的 1–2 張無法中斷，讓它做完，反正結果會進快取）。
       og 圖抓取與 PDF 解析同理：被丟掉的等待者拿到的是 GATE_DROPPED（不是 null），
       卡片若還在文件裡就由 requeueLazy 放回 IntersectionObserver 重新排隊，
       已經不在（本面板換頁）就什麼都不做（2026-11-24 更正舊註解「拿到 null」）。
       2026-11-24：被丟掉的縮圖會在下一個 macrotask 回呼 THUMB_DROPPED，
       卡片還在畫面上（＝另一個畫廊面板的卡）就重新排隊，見 setCardImage。 */
    if (this.plugin.thumbs) this.plugin.thumbs.dropPending();
    /* 封面縮圖的等待登記一併清空：本面板被丟掉的卡片已移出文件、不會再排，
       分批渲染的卡片也不會逐張 unregister，留著就是一直抓住已移除的卡片節點。 */
    this._coverWaits = null;
    if (this.plugin.ogGate) this.plugin.ogGate.dropPending();
    if (this.plugin.pdfGate) this.plugin.pdfGate.dropPending();

    // 多選狀態：換頁重置
    this.selected.clear();
    this.selAnchor = null;
    this._cardEls = new Map();
    this._cardOrder = [];
    this._selBar = null;   // 動作列在 endWall() 才掛（sticky，必須排在所有卡片之後）

    // 延遲載入：卡片捲進畫面附近才載入內文預覽 / 抓連結 og:image
    // （大資料夾不會一次觸發數百個 cachedRead 或網路請求）
    if (this._ogObserver) this._ogObserver.disconnect();
    if (this._wallIO) { this._wallIO.disconnect(); this._wallIO = null; }
    this._ogObserver = new IntersectionObserver((entries, obs) => {
      const coverGos = [];
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        obs.unobserve(en.target);
        const card = en.target;
        if (card._prevFile && card._prevEl) { this.loadPreview(card._prevFile, card._prevEl); card._prevFile = null; }
        if (card._ogFile) { this.loadLinkPreview(card._ogFile, card); card._ogFile = null; }
        if (card._pdfFile) { this.loadPdfThumb(card._pdfFile, card, card._pdfPh); card._pdfFile = null; }
        if (card._coverThumbGo) { coverGos.push(card._coverThumbGo); card._coverThumbGo = null; }
      }
      /* 筆記封面縮圖（見 setCardImage）：倒著排進佇列。
         縮圖佇列是 LIFO，entries 大致是由上到下，倒著排＝畫面最上方的先做。 */
      for (let i = coverGos.length - 1; i >= 0; i--) coverGos[i]();
    }, { rootMargin: '400px' });
  }

  // 多選動作列：sticky bottom，必須排在所有卡片之後，牆建完才掛
  endWall(container) {
    this._selBar = container.createDiv('gn-selbar');
    this._selBar.style.display = 'none';
  }

  // 建一個瀑布流 grid。一面牆可以有多個（連結 / 反向連結各一區）
  makeGrid(container) {
    const grid = container.createDiv('gn-grid');
    // 換資料夾／換標籤時，整面牆淡入一次（同一個位置重畫則不動，避免捲動時閃）
    if (this.motionOk()) {
      const key = (this.plugin.state.leftMode === 'tag' ? 'tag:' : 'dir:') + (this.path || '');
      if (this._lastGridKey !== key) { this._lastGridKey = key; grid.addClass('gn-grid-enter'); }
    }
    // 桌機：依滑桿的最小欄寬自動算欄數。
    // 手機：改用**固定欄數**（設定頁可選 1 / 2 / 3 欄），不吃桌機調大後的 cardWidth，
    //       免得在窄螢幕被撐成 1 欄。
    const isMobileUI = document.body.classList.contains('is-mobile');
    // 編輯風索引卡：欄寬有下限（GN_EDITORIAL_MIN_COL）——縮圖 94px + 內距，
    // 再窄下去標題與日期會擠在一起（2026-07-20 使用者定為目前寬度 150）。
    const isEditorial = this._layout === 'editorial';
    const edMin = isEditorial ? GN_EDITORIAL_MIN_COL : 0;
    const minCol = isMobileUI ? 120 : Math.max(edMin, this.plugin.state.cardWidth || 120);
    // 手機欄數：一般版面吃「⋯ 更多」的 1/2/3 欄設定；
    // 編輯風索引卡**固定 2 欄**（2026-07-20 使用者要求）——1 欄太空、3 欄塞不下縮圖+日期。
    const fixedCols = isMobileUI ? (isEditorial ? 2 : (this.plugin.state.mobileCols || 2)) : 0;
    const masonry = new MasonryLayout(grid, { gap: 16, minCol, fixedCols });   // 2026-07-18 12→16 更透氣
    if (!this._masonries) this._masonries = [];
    this._masonries.push(masonry);
    /* 卡片大小滑桿已移進「⋯ 更多」面板（2026-08-09 重構完成），
       它自己會通知 _masonries 與 _virtuals，這裡不再接手。 */
    return { grid, masonry };
  }

  // 建一張卡片（原 renderNoteWall 內的邏輯，抽出來讓各區共用）
  // opts: { skipPreview }
  /* 自動卡片底色（2026-07-20，設定 → 卡片牆可開關）：從封面圖抽主色，混入主題底色當卡片背景。
     （主色快取上限見 TINT_CACHE_MAX）
     ⚠️ 手動右鍵上色（gn-card-colored）永遠優先，不會被自動色蓋掉。
     快取 key＝path:mtime（同一張圖只算一次；只存記憶體，重載後重算，成本極低）。 */
  autoTintCard(card, img, key) {
    if (!this.plugin.state.autoCardColor) return;
    if (card.hasClass('gn-card-colored')) return;   // 手動上色優先
    const cache = this.plugin._tintCache || (this.plugin._tintCache = new Map());
    const apply = (rgb) => {
      if (!rgb || !card.isConnected) return;
      card.style.setProperty('--gn-tint', 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')');
      card.addClass('gn-card-tinted');
    };
    if (cache.has(key)) { apply(cache.get(key)); return; }
    const run = () => {
      const rgb = gnDominantColor(img);
      // 連 null 也記，避免反覆重算失敗的圖。加 FIFO 上限：
      // key 是 path:mtime，逛過的每一張圖都會留一筆，沒有上限就是單調成長。
      if (cache.size >= TINT_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, rgb);
      apply(rgb);
    };
    if (img.complete && img.naturalWidth) run();
    else img.addEventListener('load', run, { once: true });
  }

  /* 這面牆實際採用的圖片卡版面（2026-08-10）。
     全域預設在「⋯ 更多」設定；每個資料夾可以在牆的表頭覆寫（state.folderLayouts）。

     ⚠️ **往上找最近有指定的祖先**：`inbox/ig/designtips` 沒設就沿用 `inbox/ig` 的，
        否則那底下二十幾個子資料夾要一個一個設。
     ⚠️ 搜尋牆與標籤模式**沒有「這個資料夾」**的概念 → 一律用全域。
     ⚠️ 這支會走迴圈，但被 cardKind()／estimateCardHeight() 在每張卡上呼叫 →
        renderInner/rerenderMain 開頭算一次存進 this._layout，熱路徑只讀快取。 */
  effectiveLayout() {
    const st = this.plugin.state;
    const g = GN_LAYOUTS.includes(st.imageCardLayout) ? st.imageCardLayout : 'overlay';
    if (this._searchOn || st.leftMode === 'tag') return g;
    const map = st.folderLayouts || {};
    let path = this.path || '';
    for (;;) {
      // 驗證過才採用：舊資料可能留著已移除的版面名（例如 2026-08-10 下架的 library）
      if (GN_LAYOUTS.includes(map[path])) return map[path];
      if (!path) return g;                       // 已經問到根目錄（key 是空字串）
      const i = path.lastIndexOf('/');
      path = i < 0 ? '' : path.slice(0, i);
    }
  }

  // 這個資料夾自己有沒有指定（不含繼承）——決定表頭按鈕要不要亮
  ownLayout() {
    if (this._searchOn || this.plugin.state.leftMode === 'tag') return null;
    return (this.plugin.state.folderLayouts || {})[this.path || ''] || null;
  }

  /* 卡片依序浮現用的批次序號（2026-08-10）。
     同一個**同步批次**內建立的卡片共用一個起點：0,1,2…；批次結束（microtask）自動歸零。
     這樣不管是整面重畫（換資料夾／標籤／排序／搜尋）、捲到底補下一批（renderInChunks），
     還是虛擬牆捲動時掛上新卡片，都會自己形成一段「由前而後浮現」的節奏，
     不必在每個呼叫端手動傳索引或重設計數器。
     ⚠️ 上限 20：一批 120 張 × 每階 12ms ＝ 1.4 秒，最後幾張會慢到像沒載入。
        超過的一律用同一個延遲，看起來仍是依序鋪開但不拖尾。 */
  nextCardSeq() {
    if (!this._cardSeqPending) {
      this._cardSeq = 0;
      this._cardSeqPending = true;
      Promise.resolve().then(() => { this._cardSeqPending = false; });
    }
    return Math.min(this._cardSeq++, 20);
  }

  makeCard(grid, masonry, it, opts) {
    const o = opts || {};
    const cardColors = this.plugin.state.cardColors || {};
    const card = grid.createDiv('gn-card');
    // 依序浮現（見 nextCardSeq）。減少動態效果、或左右欄正在開合時整個跳過，卡片直接就位。
    if (this.motionOk()) {
      card.addClass('gn-card-in');
      card.style.setProperty('--gn-i', String(this.nextCardSeq()));
    }
    if (!this._cardEls.has(it.file.path)) {
      this._cardEls.set(it.file.path, []);
      this._cardOrder.push(it.file.path);   // 順序表不重複，範圍選取才不會亂
    }
    this._cardEls.get(it.file.path).push(card);
    if (it.file.path === this.activePath) card.addClass('gn-card-active');
    // 虛擬化下卡片會被卸載再重建 → 選取狀態要從 this.selected 補回來，
    // 否則捲出去再捲回來，勾選的卡就變成沒選（狀態其實還在，只是沒畫出來）
    if (this.selected.has(it.file.path)) card.addClass('gn-card-selected');
    const isMd = it.ext === 'md';
    // 全自動樣式（2026-07-19，手動樣式選單已移除）：
    // 有核取方塊的筆記 → 自動待辦卡（metadataCache.listItems 同步判斷，零讀檔）
    // （2026-07-20 移除）自動待辦卡：卡片不再渲染核取方塊清單，待辦筆記＝一般卡片（內文預覽）。
    // 待辦清單只留工具列的浮動面板一個入口。
    const skipPreview = !!o.skipPreview;

    // 卡片底色（feature 1）：底色 + 對比字色
    const cp = cardColors[it.file.path] && CARD_PALETTE_BY_KEY[cardColors[it.file.path]];
    if (cp) {
      card.addClass('gn-card-colored');
      applyCardColor(card, cp);
    }
    // 釘選角標（feature 4）：點角標即取消釘選
    if (this.isPinned(it.file.path)) {
      card.addClass('gn-card-pinned');
      const pin = card.createDiv('gn-card-pin');
      setIcon(pin, 'pin');
      pin.setAttr('title', t('Unpin'));
      pin.onclick = (e) => { e.stopPropagation(); this.togglePin(it.file.path); };
    }
    // 文字區塊置頂（iOS 備忘錄式）：日期 → 粗標題
    const body = card.createDiv('gn-body');
    // 編輯風索引卡（imageCardLayout='editorial'）：右上角「大日數 ＋ 小月年」日期塊。
    // 只在該模式建立（切換設定會 refreshViews 整頁重畫，不必常駐佔 DOM）。
    if (this._layout === 'editorial') {
      const d0 = new Date(it.ctime);
      const dbox = body.createDiv('gn-datebox');
      dbox.createSpan({ cls: 'gn-datebox-day', text: String(d0.getDate()) });
      // 月名固定英文三字母（設計元素，2026-07-20 使用者指定；不跟隨語言，中文才不會變「11月」）
      const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d0.getMonth()];
      // 年份不加撇號（2026-07-20 使用者要求）：JUL 26，不是 JUL '26
      dbox.createSpan({ cls: 'gn-datebox-my', text: mon + ' ' + String(d0.getFullYear()).slice(2) });
    }
    body.createDiv('gn-date').setText(fmtDate(it.ctime));
    const titleEl = body.createDiv('gn-title');
    if (this._searchQ) gnHighlightInto(titleEl, it.name, gnHighlightTerms(this._searchQ));
    else titleEl.setText(it.name);

    if (it.src) {
      // 有封面 → 圖片在上、標題/日期在下
      card.addClass('gn-has-img');
      const img = card.createEl('img');
      img.loading = 'lazy';
      img.decoding = 'async';   // 非同步解碼：不擋主執行緒（手機捲動時很有感）
      /* 載入骨架（2026-08-10）：圖片還沒進來時給一塊會微微流動的底，
         讓「還在載」看起來是刻意的狀態，而不是破圖或空白。
         版位不會因此跳動 —— applyDim() 已用 _dimIndex 的長寬比先把高度佔好。
         ⚠️ once 一定要加：捲動時同一張 img 可能被瀏覽器重新解碼觸發多次 load。 */
      img.addClass('gn-img-skeleton');
      const doneSkel = () => img.removeClass('gn-img-skeleton');
      img.addEventListener('load', doneSkel, { once: true });
      img.addEventListener('error', doneSkel, { once: true });
      if (img.complete && img.naturalWidth) doneSkel();   // 快取命中：load 不會再觸發
      this.setCardImage(img, it);
      this.autoTintCard(card, img, it.file.path + ':' + it.file.stat.mtime);   // 自動卡片底色（設定可開關）
      // 圖片卡預設不顯示內文（2026-07-18 移除 hover 內文，省讀檔）；
      // 但「編輯風索引卡」要有內文預覽（2026-07-20）→ 該模式下補建，走既有延遲載入管線（捲到才 cachedRead）。
      if (isMd && !skipPreview && this._layout === 'editorial') {
        const prev = body.createDiv('gn-preview');
        card._prevEl = prev; card._prevFile = it.file;
      }
    } else if (!isMd) {
      // 非 md 且無封面 → 檔型「圖示封面」卡：套 gn-has-img 圖片卡版型（icon 方塊當封面、標題/日期在下），
      //   與圖片卡一致（canvas/base/pdf 皆然）。PDF 渲染第一頁 → 之後無縫換成真圖封面。
      card.addClass('gn-has-img');
      // gn-icon-cover 取代原本的 :has(.gn-fileicon)（2026-07-31）：
      // 「封面其實是檔型圖示、不是真圖」→ 文字不疊在圖上。
      // PDF 之後渲染出封面時會在 loadPdfThumb 移除這個 class。
      card.addClass('gn-icon-cover');
      const ph = card.createDiv('gn-fileicon');
      setIconCached(ph.createDiv('gn-fileicon-ic'), iconForExt(it.ext));       // icon 在上
      ph.createSpan('gn-fileicon-label').setText(it.ext.toUpperCase());  // 文字（BASE / CANVAS…）在下，一起置中
      /* Canvas 不抓縮圖（2026-08-01 使用者要求）：以前會把 canvas 裡第一張嵌入圖當封面，
         但那張圖是隨機的、跟 canvas 的內容無關，同一面牆上每張 canvas 卡長得都不一樣。
         改成一律灰底 + CANVAS 字樣，跟 base 一致、也一眼看得出檔案類型。
         PDF 保留渲染第一頁——那確實代表該檔案的內容。 */
      /* 捲到才渲染。這裡**不查** window.pdfjsLib：pdf.js 是 Obsidian 開過 PDF 之後
         才注入的，建卡當下查的話，本次工作階段還沒開過 PDF 的使用者會讓整批卡片
         永遠不排縮圖（直到整面牆重畫）。檢查移到 loadPdfThumb（進視野時）。 */
      if (it.ext === 'pdf') {
        card._pdfFile = it.file; card._pdfPh = ph;
        // 高度已按縮圖的長寬比估 → 縮圖進來前先別量（見 cardSettled）
        if ((this.plugin._dimIndex || {})[this.lateDimKeyOf(it)]) card._lateImg = true;
      }
    } else {
      // md 無封面 → 顯示內文預覽；同時試抓外部連結 og:image，抓到則以圖代文
      if (!skipPreview) {
        const prev = body.createDiv('gn-preview');
        card._prevEl = prev; card._prevFile = it.file;   // 延遲載入內文
      }
      card._ogFile = it.file;   // 捲到才抓 og:image（持久快取）
      // 高度已按 og 圖的長寬比估 → 圖進來前先別量（見 cardSettled）
      if ((this.plugin._dimIndex || {})[this.lateDimKeyOf(it)]) card._lateImg = true;
    }

    // （2026-07-20 移除）卡片上的「顯示連結牆」🔗 按鈕：連結牆功能整套下架。

    let ndrag = false;
    const activate = (e) => {
      if (ndrag) return;
      if (e.metaKey || e.ctrlKey) {
        // 起手第一下複選：把「目前開啟中的那張卡」一併納入——
        // 使用者的心理模型是「這張＋那張」是同一組動作（Finder 行為，2026-07-18）
        if (!this.selected.size && this.activePath && this.activePath !== it.file.path
            && this.cardElsFor(this.activePath).length) {
          this.toggleSel(this.activePath);
        }
        this.toggleSel(it.file.path);
        this.selAnchor = it.file.path;
      }
      else if (e.shiftKey && (this.selAnchor || this.activePath)) {
        // 範圍選取的錨點：優先用上次複選的卡，沒有就用目前開啟中的卡
        this.rangeSel(this.selAnchor || this.activePath, it.file.path);
      }
      else if (this.selected.size) { this.clearSel(); }
      else { this.openNote(it.file, false); }
    };
    card.onclick = activate;
    /* 鍵盤（2026-11-24，桌機限定）：卡片可 Tab 到，Enter 走**跟點擊同一條路徑**（activate），
       修飾鍵也一樣：Cmd／Ctrl＋Enter＝加減選、Shift＋Enter＝範圍選（這個外掛的 Cmd＋點擊
       本來就是多選、不是開新分頁；要開新分頁走右鍵選單的「在新分頁開啟」）。
       虛擬捲動會卸載／重掛卡片，這裡不追焦點、也不做方向鍵導覽。 */
    if (!document.body.classList.contains('is-mobile')) {
      card.tabIndex = 0;
      card.setAttr('role', 'link');
      card.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.target !== card || isImeKey(e)) return;
        e.preventDefault();
        activate(e);
      });
    }

    // 拖曳搬移：把筆記拖到左側資料夾列
    card.setAttr('draggable', 'true');
    card.addEventListener('dragstart', (e) => {
      ndrag = true;
      this.drag = { kind: 'note', path: it.file.path };   // GN 內部用（拖到樹狀圖搬檔案）
      card.addClass('gn-card-dragging');
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'all';

      /* 讓 Canvas / 編輯器 / 其他外掛也收得到（2026-08-01）。
         以前只設了 effectAllowed，dataTransfer 裡什麼都沒放 → 卡片只能在 GN 內部拖，
         拖到 Canvas 完全沒反應。

         Obsidian 自己的檔案總管走 app.dragManager：
           dragFile(evt, file, source) 會 ① 把 obsidian:// 網址寫進 dataTransfer
                                        ② 回傳 { type:'file', file, icon, title } 描述物件
           再交給 onDragStart(evt, draggable)。
         Canvas 是用 dragManager.handleDrop 接收，走同一條路才會變成「檔案節點」，
         而不是純文字節點。

         ⚠️ app.dragManager 未列在官方 API typings（雖然大量外掛都在用）。
            這裡做特徵偵測，取不到就退回 text/plain 的 wiki 連結 ——
            至少還能拖出一個文字節點，不會整個沒反應。 */
      try {
        const dm = this.app.dragManager;
        if (dm && typeof dm.dragFile === 'function' && typeof dm.onDragStart === 'function') {
          dm.onDragStart(e, dm.dragFile(e, it.file, 'gallery-navigator'));
        } else if (e.dataTransfer) {
          e.dataTransfer.setData('text/plain', '[[' + this.app.metadataCache.fileToLinktext(it.file, '', true) + ']]');
        }
      } catch (err) {
        // 2026-11-24：退路的連結文字改用 fileToLinktext（同右鍵「複製 wiki 連結」），
        // 以前用 basename，圖片／PDF／Canvas 少了副檔名會連不到
        try { if (e.dataTransfer) e.dataTransfer.setData('text/plain', '[[' + this.app.metadataCache.fileToLinktext(it.file, '', true) + ']]'); } catch (e2) {}
      }
    });
    card.addEventListener('dragend', () => {
      this.drag = null;
      card.removeClass('gn-card-dragging');
      setTimeout(() => { ndrag = false; }, 0);
    });

    // 右鍵（桌機）/ 長按（手機）選單
    this.wireContextMenu(card, () => {
      const menu = new Menu();
      menu.addItem((i) => i.setTitle(t('Open')).setIcon('file').onClick(() => this.openNote(it.file, false)));
      menu.addItem((i) => i.setTitle(t('Open in new tab')).setIcon('plus').onClick(() => this.openNote(it.file, true)));
      menu.addItem((i) => i.setTitle(t('Move to…')).setIcon('folder-input').onClick(() =>
        new FolderSuggest(this.app, (target) => this.moveItem(it.file, target)).open()));
      // 標籤模式：移除「目前檢視中的標籤」（2026-07-19）
      const curTag = this.plugin.state.leftMode === 'tag' ? this.plugin.state.activeTag : null;
      if (curTag && curTag !== '__untagged__') {
        menu.addItem((i) => i.setTitle(t('Remove #{{tag}} from this note', { tag: curTag }))
          .setIcon('tag').onClick(() => this.removeTagFromNote(it.file, curTag)));
      }
      menu.addSeparator();
      // 釘選到頂部（feature 4）
      menu.addItem((i) => i.setTitle(this.isPinned(it.file.path) ? t('Unpin') : t('Pin to top'))
        .setIcon('pin').onClick(() => this.togglePin(it.file.path)));
      // 加入最愛（feature 3）
      menu.addItem((i) => i.setTitle(this.isFavorite('file', it.file.path) ? t('Remove from favorites') : t('Add to favorites'))
        .setIcon('star').onClick(() => this.toggleFavorite('file', it.file.path)));
      // 卡片顏色（feature 1）
      menu.addItem((i) => {
        i.setTitle(t('Card color')).setIcon('palette');
        const sub = i.setSubmenu();
        const cur = (this.plugin.state.cardColors || {})[it.file.path] || null;
        sub.addItem((s) => s.setTitle(t('None')).setChecked(!cur).onClick(() => this.setCardColor(it.file.path, null)));
        CARD_PALETTE.forEach((p) => {
          sub.addItem((s) => {
            s.setTitle(t(p.label)).setIcon('square').setChecked(cur === p.key)
              .onClick(() => this.setCardColor(it.file.path, p.key));
            try { if (s.iconEl) { s.iconEl.style.color = p.bg; s.iconEl.style.fill = p.bg; } } catch (e) {}
          });
        });
      });
      menu.addSeparator();
      /* 2026-11-24：以前是 '[[' + 不含副檔名的檔名 + ']]'，圖片／PDF／Canvas 會連不到
         （[[photo]] 找不到 photo.jpg）。改用 fileToLinktext，與多選的「複製連結」相同：
         md 省略副檔名、其他檔保留，同名檔自動帶路徑。 */
      menu.addItem((i) => i.setTitle(t('Copy wiki link')).setIcon('link').onClick(() =>
        copyToClipboard('[[' + this.app.metadataCache.fileToLinktext(it.file, '', true) + ']]')));
      if (this.canReveal()) {
        menu.addItem((i) => i.setTitle(t('Reveal in system explorer')).setIcon('folder-open').onClick(() => this.revealInSystem(it.file)));
      }
      menu.addSeparator();
      menu.addItem((i) => i.setTitle(t('Delete')).setIcon('trash').setWarning(true).onClick(() => this.confirmDelete(it.file)));
      return menu;
    });

    // 有延遲工作（內文預覽 / 連結圖 / PDF 縮圖 / 筆記封面縮圖）→ 掛觀察器，捲到附近才載入
    if (card._prevFile || card._ogFile || card._pdfFile || card._coverThumbGo) this._ogObserver.observe(card);

    // masonry 為 null＝虛擬化模式：位置與寬度由 VirtualWall 統一寫，這裡只設定位方式
    if (masonry) masonry.add(card);
    else { card.style.position = 'absolute'; card.style.top = '0'; card.style.left = '0'; }
    return card;
  }

  /* 虛擬化卸載一張卡片前的清理。
     ⚠️ 一定要把 el 從 _cardEls 裡拿掉：那個 Map 是選取、範圍選取、捲動定位共用的
        參照表，留著已移除的節點會讓後續操作對著殭屍元素設 class（看起來像沒反應）。 */
  unregisterCard(el, it) {
    if (this._ogObserver) { try { this._ogObserver.unobserve(el); } catch (e) {} }
    el._coverThumbGo = null;                   // 還沒捲到就被卸載：封面縮圖根本不用排
    const coverPath = this.dropCoverWait(el);  // 已經在排的筆記封面縮圖（圖檔路徑）
    const thumbs = this.plugin.thumbs;
    const arr = this._cardEls && this._cardEls.get(it.file.path);
    /* 筆記封面：沒有別的筆記卡在等同一張圖、也沒有那張圖自己的圖片卡掛著，才取消。
       ⚠️ 縮圖佇列以圖檔路徑去重，取消會把整個項目（連同別張卡的回呼）一起丟掉，
          別張卡就會永遠停在空白佔位。拿不準時寧可不取消（最多是背景多做一張）。 */
    if (coverPath && thumbs && !this.coverWaiting(coverPath)) {
      const imgCards = this._cardEls && this._cardEls.get(coverPath);
      if (!(imgCards && imgCards.length)) {
        try { thumbs.cancel(coverPath); } catch (e) {}
      }
    }
    if (!arr) return;
    const i = arr.indexOf(el);
    if (i >= 0) arr.splice(i, 1);
    /* 這個路徑已經沒有任何掛載中的卡片 → 取消它排隊中的縮圖工作，
       別讓看不見的卡片排擠掉現在畫面上的（已在解碼的無法中斷，讓它做完）。
       ⚠️ 一定要等 splice 之後再判斷：同一個檔案可能同時有多張卡（互相引用的牆），
          還有別張卡在等的話就不能取消。
       ⚠️ 同一張圖也可能是某則筆記的封面、有筆記卡正在等它 → 也不能取消。 */
    if (!arr.length && thumbs && !this.coverWaiting(it.file.path)) {
      try { thumbs.cancel(it.file.path); } catch (e) {}
    }
  }

  /* 卡片還沒建出來時的高度估計。準不準只影響捲動時的跳動幅度，
     不影響正確性——卡片真的掛上去後 VirtualWall.measure() 會用實測值取代。 */
  /* 啟動長寬比預取，並在每補齊一批之後讓版面用新資訊重算。
     兩條渲染路徑（虛擬化 / 分批）都會走這裡：
       • 虛擬化 → invalidateEstimates()，重算尚未量測項目的預測高度
       • 分批   → relayoutWalls()，masonry 重新排一次
     換資料夾時 start() 內部會先 cancel()，舊資料夾的回呼一律作廢。 */
  startDimPrefetch(notes) {
    const pf = this.plugin.dimPrefetch;
    if (!pf) return;
    pf.start(notes, () => {
      if (!this.contentEl || !this.contentEl.isConnected) return;
      const vws = this._virtuals || [];
      if (vws.length) for (const vw of vws) vw.invalidateEstimates();
      else this.relayoutWalls();
    });
  }

  /* 卡片分類，給 VirtualWall 分開學「該類版型的固定開銷」。
     同一類的卡片，實際高度減掉算式基準之後應該幾乎是常數；
     混在一起學的話（例如把純文字卡跟圖片卡算成同一類）平均值會被拉歪，
     預測就永遠命中不了、總高度也就一直在修 → 捲軸拇指一直跳。 */
  /* 這張卡的高度是否已經定案（可以拿去量測與學習）。

     ⚠️ 沒有這一關會出大事：卡片剛掛上去時圖片還沒載入，量到的是 4:3 佔位高度，
        不是真正的圖片高度。把它當真值會 (a) 壓扁該卡，(b) 更糟的是被學進
        「版型固定開銷」——實測會學成 −141px 這種離譜的值，連帶把所有還沒
        量測的卡片一起壓扁 → 總高度塌陷 → 捲軸拇指變得很長，等圖片陸續載入
        才長回來、拇指再變短。

     判斷方式：卡片裡每個 <img> 都要 complete 且有 naturalWidth。
     還沒設 src 的 img（縮圖產生中）complete 是 true 但 naturalWidth 為 0，
     所以這個條件同時涵蓋「圖片載入中」與「縮圖還在背景產生」。
     沒有任何圖片的純文字卡直接算定案。 */
  cardSettled(el) {
    const imgs = el.querySelectorAll ? el.querySelectorAll('img') : [];
    for (const im of imgs) {
      if (!im.complete || !im.naturalWidth) return false;
    }
    /* 內文預覽同樣是非同步才填進來的（loadPreview 要 cachedRead）。
       卡片剛建立時 .gn-preview 只是個空 div，這時量到的是「沒有預覽文字」的矮高度。

       ⚠️ 以前這裡只擋圖片、沒擋文字，於是純文字卡會：
         • 空殼高度被當成真值寫進高度表
         • 更糟：還被 _learn() 學進該版型 'text' 類的固定開銷常數
           → 連帶把所有尚未量測的文字卡一起壓扁
         文字載入後高度又長回來 → _pack() 重排 → 下方卡片整批跳位。
       這與上面「圖片還沒載完不能採信」是同一個坑，只是換成文字。

       判斷方式：沒有內容可預覽時 loadPreview 會把元素 remove()（找不到文字、
       或讀檔失敗都會），所以「元素還在、卻還沒有文字」就代表仍在載入中。 */
    const prev = el.querySelector ? el.querySelector('.gn-preview') : null;
    if (prev && !prev.textContent) return false;

    /* 這張卡的高度是按「之後會長出 og 圖／PDF 縮圖」估的，但圖還沒插進來。
       此刻量到的是「還沒有圖」的矮高度，採信它會造成兩次重排：
       先被壓回文字卡高度，圖進來後再撐開。等圖到位（或確定不會有圖，
       屆時 loadLinkPreview／loadPdfThumb 會清掉這個旗標）再量。 */
    if (el._lateImg) return false;

    return true;
  }

  cardKind(it) {
    const layout = this._layout || 'overlay';
    const dims = this.plugin._dimIndex || {};
    /* 有長寬比可用的「延遲圖片卡」（og／PDF）走的是圖片算式，
       固定開銷跟純文字卡差很多，混在一起學會把兩邊都拉歪 → 獨立一類。 */
    if (!it.src) return layout + (dims[this.lateDimKeyOf(it)] ? ':late' : ':text');
    // 長寬比已知與未知要分開：未知的用 4:3 猜，算式基準本身就不可靠，
    // 不該把它的誤差混進「已知長寬比」那一類的開銷常數裡
    const known = !!dims[this.dimKeyOf(it)];
    return layout + (known ? ':img' : ':img?');
  }

  estimateCardHeight(it, colW) {
    /* ⚠️ 三種圖片卡版型的文字區定位不同，估計必須分開算，
          不然整批卡片會被系統性高估或低估，總高度一路被修正 → 捲軸一直跳：
            overlay（預設）：.gn-body 是 position:absolute 疊在圖上 → **不佔高度**
            stacked        ：.gn-body 在圖片下方（relative）→ 約 +62px
            editorial      ：另有日期塊與內文預覽 → 約 +96px
          （見 gallery.css:540 / 1423 兩組規則） */
    const layout = this._layout;
    /* 上次實際量到的高度（同欄寬、同版型、檔案未改動）→ 直接採信。
       這是「第二次開同一個資料夾完全不閃」的關鍵：_pack() 第一輪就算出正確位置，
       之後 measure() 量到的與預測一致 → changed 恆為 false → 不再重排。
       放在最前面，因為它比任何推算都準（它就是實測值）。 */
    const known = this.plugin.cardHeightFor(this.dimKeyOf(it), colW, layout || 'overlay');
    if (known) return known;

    const dims = this.plugin._dimIndex || {};
    // 圖片卡的高度：欄寬 × 長寬比，再加上該版型文字區的固定開銷
    const imgCard = (ratio) => {
      const imgH = colW * ratio;
      if (layout === 'editorial') return imgH + 96;
      if (layout === 'stacked') return imgH + 62;
      return imgH;
    };

    if (it.src) {
      const d = dims[this.dimKeyOf(it)];
      // 長寬比未知（第一次看到這張圖）→ 用 4:3 當中性預設，載入後會校正
      return imgCard((d && d[0] > 0 && d[1] > 0) ? (d[1] / d[0]) : 0.75);
    }

    /* 現在沒封面，但 og:image／PDF 縮圖之後會補進來 → 照圖片卡估，別用文字卡的 180。
       這是「捲動時下方卡片一直跳位」的主因（見 lateDimKeyOf）。 */
    const late = dims[this.lateDimKeyOf(it)];
    if (late && late[0] > 0 && late[1] > 0) return imgCard(late[1] / late[0]);

    return layout === 'editorial' ? 150 : 180;   // 真的沒有圖：內文預覽卡
  }

  // keepOrder: 保持傳入順序，不套日期排序、不把釘選浮到最前
  //            （搜尋結果必須維持 BM25 相關性排名，一排序就毀了）
  renderNoteWall(container, folder, filesOverride, headOverride, keepOrder, emptyText) {
    const app = this.app;

    // 攤平模式（全域開關）：遞迴顯示該資料夾底下所有子孫筆記
    const flatten = !filesOverride && folder && this.plugin.state.flattenFolders;

    const headText = headOverride || (folder && folder.path && folder.path !== '/' ? folder.path : this.app.vault.getName());
    /* 牆內表頭（2026-08-10 改）：左邊**只顯示當下資料夾名**（原本是整串可點的麵包屑，
       層級深時很長；上下層改用左欄的樹導覽），右邊放「這面牆」專屬的控制項。 */
    const head = container.createDiv('gn-main-head');
    const isMobileUI = document.body.classList.contains('is-mobile');
    if (!headOverride && folder) {
      const name = folder.path && folder.path !== '/'
        ? folder.path.split('/').pop()
        : this.app.vault.getName();
      head.createSpan({ cls: 'gn-bar-title-text', text: name });
    } else {
      head.createSpan({ cls: 'gn-bar-title-text', text: headText });
    }
    this.addPaneBack(head);

    /* 右上角：（桌機）新建 / 標籤 / 版面 / 攤平（2026-08-10 從工具列移來，2026-08-11 手機也沿用；
       新建是 2026-11-21 才從桌機膠囊列移來，手機沒有這顆，見下方）。
       三者只作用於「目前這面牆」，放在牆的表頭比放在全域工具列更貼近作用範圍。
       只在資料夾檢視出現 —— 搜尋牆與標籤模式下它們都沒有作用（理由見工具列那段）。
       手機沿用同一套之後，「⋯ 更多」裡的標籤膠囊與攤平列就是重複入口，已一併移除。
       ⚠️ 手機的表頭標題本來是置中的（2026-07-20 指定）。有按鈕時要改成左靠，
          否則標題只會在「扣掉按鈕之後的剩餘空間」裡置中 → 看起來偏左、像沒對齊。
          用 state class 而不是 :has()（上架規範禁用，見 07-31）。 */
    if (!headOverride && folder && this.plugin.state.leftMode !== 'tag') {
      head.addClass('gn-head-has-acts');
      const acts = head.createDiv('gn-head-acts');

      /* 在此新建（2026-11-21 從桌機膠囊列移來，使用者要求）。**桌機限定** ——
         手機的入口仍是底部工具列那顆，兩邊同時出現就是重複入口。
         · 排在最左：原本三顆（標籤／版面／攤平）離右緣的位置完全不變
         · 建在「這面牆」的資料夾：直接用傳進來的 folder，不必再 folderAt(this.path)
         · 搜尋開啟但還沒打字時，牆上仍是資料夾內容、表頭也在 —— 但牆面右鍵的
           wireMainCreateMenu() 在 _searchOn 時是擋掉的，同一個功能的兩個入口要一致
           → 這裡給 aria-disabled（版位不跳），不掛 onclick。 */
      let newBtn = null;
      if (!isMobileUI) {
        const canCreate = !this._searchOn;
        newBtn = this.mkBarBtn(acts, 'file-plus',
          t('Create here (folder / note / canvas / base)'),
          { disabled: !canCreate, cls: 'gn-head-btn', key: 'new' });
        if (canCreate) newBtn.onclick = (e) => {
          e.stopPropagation();
          this.openCreatePopover(newBtn, folder);
        };
      }

      const nTags = this.folderTags().length;
      // 亮起的條件是「面板展開中」**或**「正在篩選」—— 面板收起來時仍看得出有套篩選
      const filtering = !!(this._tagFilter && this._tagFilter.size);
      const tagsBtn = this.mkBarBtn(acts, 'tags',
        nTags ? t('Tags in this folder') + ' · ' + nTags : t('Tags in this folder'),
        { on: filtering || !!this._tagOpen, disabled: !nTags, cls: 'gn-head-btn', key: 'tags' });
      if (nTags) tagsBtn.onclick = (e) => {
        e.stopPropagation();
        this._tagOpen = !this._tagOpen;
        // 只切 class，不重畫 —— 卡片會被 CSS 的高度補間自然推下去
        const bar = this._main && this._main.querySelector('.gn-tagbar');
        if (bar) bar.toggleClass('gn-tagbar-open', !!this._tagOpen);
        if (bar && !isMobileUI) bar.inert = !this._tagOpen;   // 收起時晶片不能被 Tab 到（見建立處）
        /* ⚠️ 亮起的 class 要跟 mkBarBtn 建立時一致（2026-11-24 修）：桌機 is-active、手機 gn-btn-on。
           以前寫死 is-active → 手機點了標籤鈕，亮起狀態完全不會變。 */
        tagsBtn.toggleClass(isMobileUI ? 'gn-btn-on' : 'is-active',
          !!this._tagOpen || !!(this._tagFilter && this._tagFilter.size));
      };

      /* 這個資料夾的圖片卡版面（2026-08-10）。全域預設在「⋯ 更多」，這裡是**單一資料夾的覆寫**。
         · 圖示 = 目前**實際生效**的版面（含從祖先繼承來的）
         · 只有「這個資料夾自己有指定」時才亮起 —— 繼承來的不亮，
           否則設了 inbox/ig 之後底下每個子資料夾都亮，看不出是誰設的
         · 選單第一項是「跟隨全域」（清掉覆寫）—— 沒有這個三態的話，
           點過一次就永久脫離全域預設，之後改全域對它無效（設定繼承的經典陷阱） */
      const own = this.ownLayout();
      const eff = this._layout || 'overlay';
      const LAYOUTS_H = [['overlay', 'image', 'Photo'], ['stacked', 'frame', 'Museum'], ['editorial', 'type', 'Editor']];
      const effIcon = (LAYOUTS_H.find((x) => x[0] === eff) || LAYOUTS_H[0])[1];
      const effName = (LAYOUTS_H.find((x) => x[0] === eff) || LAYOUTS_H[0])[2];
      const layoutBtn = this.mkBarBtn(acts, effIcon,
        t('Image card layout') + ' · ' + t(effName),
        { on: !!own, cls: 'gn-head-btn', key: 'layout' });
      layoutBtn.onclick = (e) => {
        e.stopPropagation();
        const key = this.path || '';
        const rows = [{
          icon: 'rotate-ccw',
          label: t('Follow global'),
          checked: !own,
          onClick: () => {
            const map = Object.assign({}, this.plugin.state.folderLayouts || {});
            delete map[key];
            this.plugin.state.folderLayouts = map;
            this.plugin.saveState();
            this.render();
          },
        }];
        for (const [k, icon, label] of LAYOUTS_H) {
          rows.push({
            icon, label: t(label), checked: own === k,
            onClick: () => {
              const map = Object.assign({}, this.plugin.state.folderLayouts || {});
              map[key] = k;
              this.plugin.state.folderLayouts = map;
              this.plugin.saveState();
              this.render();   // 版面會改卡片結構與欄寬下限 → 整頁重畫
            },
          });
        }
        this.openListPopover(layoutBtn, rows);
      };

      const flatBtn = this.mkBarBtn(acts, 'layers',
        t('Flatten: include all subfolders'),
        { on: !!this.plugin.state.flattenFolders, cls: 'gn-head-btn', key: 'flatten' });
      flatBtn.onclick = () => {
        this.plugin.state.flattenFolders = !this.plugin.state.flattenFolders;
        this.plugin.saveState();
        this.render();
      };
      // 鍵盤可及性：比照工具列，只在桌機補（手機不掛原生 clickable-icon，也沒有焦點框樣式）。
      // 表頭每次重畫都是新建的按鈕，這裡只會掛一次監聽器。
      if (!isMobileUI) for (const b of [newBtn, tagsBtn, layoutBtn, flatBtn]) this.wireKeyButton(b);

      /* 內嵌標籤面板：表頭下方、卡片上方。展開時把卡片往下推（見 .gn-tagbar 的說明）。
         ⚠️ 一律建立（只要有標籤），開合只切 class —— 這樣按鈕的 onclick 不必重畫，
            也就沒有「重畫後錨點失效」的問題。 */
      if (nTags) {
        const bar = container.createDiv('gn-tagbar');
        bar.toggleClass('gn-tagbar-open', !!this._tagOpen);
        /* 桌機鍵盤（2026-11-24）：晶片現在可聚焦了，但面板收起時它們只是高度 0、仍在 DOM 裡
           → 不擋的話 Tab 會停在看不見的晶片上。inert 讓整塊在收起時不可聚焦、不可點。
           手機不掛：手機沒有接鍵盤導覽，收起的面板本來也點不到。 */
        if (!isMobileUI) bar.inert = !this._tagOpen;
        const inner = bar.createDiv('gn-tagbar-inner');
        this.fillTagChips(inner, this.folderTags());
        if (this._tagFilter && this._tagFilter.size) {
          const clear = inner.createDiv('gn-tagbar-clear');
          clear.setText(t('Clear'));
          clear.onclick = () => { this._tagFilter = new Set(); this.rerenderMain(); };
        }
      }
    }
    // 狀態膠囊（攤平／標籤篩選）獨立成一列，放在卡片牆頂端、不再塞進工具列標題列（2026-07-20）：
    //   多選標籤時字串會很長（#a #b #c ✕），塞在工具列會把麵包屑擠爆＝破格。
    //   獨立一列後可自行換行（flex-wrap），長度再長也不影響工具列。
    const tagFilterOn = !filesOverride && this._tagFilter && this._tagFilter.size;
    if (flatten || tagFilterOn) {
      const chips = container.createDiv('gn-wall-chips');
      if (flatten) chips.createSpan({ cls: 'gn-head-flat', text: t('Including subfolders') });
      // 標籤篩選中 → **每個標籤各自一顆膠囊**，點哪顆就只移除那一個篩選條件
      // （2026-07-20 改：原本全部標籤擠成一顆、一點就整組清空，無法逐一取消）
      if (tagFilterOn) {
        for (const tag of [...this._tagFilter]) {
          const chip = chips.createSpan({ cls: 'gn-head-flat gn-head-tag', text: '#' + tag + ' ✕' });
          chip.setAttr('title', t('Remove this filter'));
          chip.onclick = () => {
            this._tagFilter.delete(tag);
            this.rerenderMain();
          };
          /* 鍵盤（2026-11-24，桌機）：Enter／空白＝移除這個篩選。這顆會跟著消失，
             焦點改交給剩下的第一顆篩選膠囊；都沒了就交給表頭的標籤鈕。 */
          if (!isMobileUI) {
            this.wireKeyButton(chip, () => this._main && (
              this._main.querySelector('.gn-wall-chips .gn-head-tag')
              || this._main.querySelector('.gn-head-btn[data-gnk="tags"]')));
          }
        }
      }
    }

    let items = filesOverride
      ? filesOverride.map((f) => itemFromFile(app, f))
      : (flatten ? notesInDeep(app, folder, new Set(this.plugin.state.hiddenFolders || [])) : notesIn(app, folder));
    // 本夾標籤篩選（「更多」面板的膠囊；多選＝OR，含子標籤）
    if (tagFilterOn) items = items.filter((it) => it.ext === 'md' && this.matchTagFilter(it.file));
    const sorted = keepOrder ? items : sortItems(items, this.plugin.state.sort || 'new');
    // 釘選的卡片浮到最前（feature 4），其餘維持原排序
    const pinnedSet = new Set(this.plugin.state.pinnedCards || []);
    const notes = keepOrder ? sorted : [
      ...sorted.filter((it) => pinnedSet.has(it.file.path)),
      ...sorted.filter((it) => !pinnedSet.has(it.file.path)),
    ];
    // 此資料夾是否隱藏內文預覽
    const perFolderHide = folder ? (this.plugin.state.noPreviewFolders || []).includes(folder.path) : false;

    this.beginWall(container);
    const { grid, masonry } = this.makeGrid(container);

    if (!notes.length) {
      container.createDiv('gn-empty').setText(emptyText || t('No notes'));
      return;
    }

    // ⚠️ 分批渲染（不要一次畫完）：
    //   img/ 這種 4000+ 檔的資料夾若一次生成 4000 張卡片，光是瀑布流重排就要量測 4000 次 offsetHeight，
    //   旋轉螢幕／切分頁時整批重排 → iOS WebView 記憶體爆掉 → Obsidian 直接重載。
    //   改成先畫一批，捲到底再補下一批（哨兵 + IntersectionObserver）。
    this.renderInChunks(container, grid, masonry, notes, { skipPreview: perFolderHide });
    this.endWall(container);
  }

  /* 虛擬化瀑布流：只保留視窗上下各一屏的卡片，其餘拆掉（見 virtual.js）。
     小資料夾不走這條——幾十張卡全留著沒有成本，反而省下估計/校正的複雜度與跳動。 */
  renderVirtual(container, grid, masonry, notes, opts) {
    // masonry 不再管理項目，收掉以免它的 ResizeObserver 跟 VirtualWall 打架
    try { masonry.destroy(); } catch (e) {}
    const mi = (this._masonries || []).indexOf(masonry);
    if (mi >= 0) this._masonries.splice(mi, 1);

    /* 順序表一次填滿：範圍選取（shift 點選）要能跨到還沒建出來的卡片。
       ⚠️ _cardEls 也要一起預填空陣列。makeCard 是用「_cardEls 沒有這個 path」
          當作「第一次見到，推進 _cardOrder」的判斷；只填 _cardOrder 不填 _cardEls
          的話，每張卡第一次掛載時都會再推一次 → 順序表出現重複 → 範圍選取抓錯範圍。 */
    this._cardOrder = [];
    this._cardEls = new Map();
    for (const n of notes) {
      const p = n.file.path;
      if (this._cardEls.has(p)) continue;   // 同一檔案重複出現時只登記一次（與原本語意一致）
      this._cardEls.set(p, []);
      this._cardOrder.push(p);
    }

    const vw = new VirtualWall({
      scroller: container.closest('.gn-main') || container,
      grid,
      gap: masonry.gap,
      minCol: masonry.minCol,
      fixedCols: masonry.fixedCols,
      create: (it) => this.makeCard(grid, null, it, opts || {}),
      destroy: (el, it) => this.unregisterCard(el, it),
      estimate: (it, colW) => this.estimateCardHeight(it, colW),
      kindOf: (it) => this.cardKind(it),
      isSettled: (el) => this.cardSettled(el),
      // 實測高度存進索引：下次開同一個資料夾就能一次算準、完全不重排
      onMeasured: (it, h, colW) => this.plugin.recordCardHeight(this.dimKeyOf(it), h, colW, this._layout || 'overlay'),
    });
    // 圖片載入完成 → 卡片高度變了 → 重新量測。
    // 捕獲階段一條就涵蓋所有後續插入的圖（load 不冒泡）。
    grid.addEventListener('load', () => vw.notifyContentChanged(), true);
    if (!this._virtuals) this._virtuals = [];
    this._virtuals.push(vw);
    vw.setItems(notes);
    /* 保險：setItems 當下 grid 可能還沒完成版面（容器仍在組裝中），
       此時量到的 gridTop / clientWidth 會是錯的 → 下一個 frame 再算一次。 */
    requestAnimationFrame(() => { if (grid.isConnected) vw.relayout(); });
  }

  // 分批把卡片畫進瀑布流：先畫第一批，捲到接近底部才補下一批
  renderInChunks(container, grid, masonry, notes, opts) {
    const isMobileUI = document.body.classList.contains('is-mobile');

    /* 先在背景把整批的長寬比補齊。
       卡片高度＝欄寬 × 長寬比（overlay 版型實測固定開銷僅 0.4px），
       所以長寬比一旦到齊，總高度就是算得準的，捲軸不會再收斂。
       原本只有「卡片被掛上去且圖片載完」才記錄，虛擬化一次只掛十幾張，
       305 張的資料夾捲半天命中率也才 3% —— 總高度永遠在變。
       這裡改成一開資料夾就整批補，補完存進 dims.json，下次直接命中。 */
    this.startDimPrefetch(notes);
    /* 超過這個量才虛擬化。門檻不能太低：虛擬化靠估計高度排版，
       第一次瀏覽（長寬比還沒進索引）捲動會有輕微跳動，小資料夾不值得付這個代價。 */
    const VIRTUAL_MIN = isMobileUI ? 150 : 300;
    if (this.plugin.state.virtualWall !== false && notes.length >= VIRTUAL_MIN) {
      this.renderVirtual(container, grid, masonry, notes, opts);
      return;
    }
    const CHUNK = isMobileUI ? 40 : 120;      // 手機一次 40 張、桌機 120 張
    let drawn = 0;

    const drawNext = () => {
      const end = Math.min(drawn + CHUNK, notes.length);
      for (let i = drawn; i < end; i++) this.makeCard(grid, masonry, notes[i], opts || {});
      drawn = end;
      if (drawn >= notes.length && this._wallIO) { this._wallIO.disconnect(); this._wallIO = null; }
      if (sentinel) sentinel.style.display = drawn >= notes.length ? 'none' : '';
    };

    // 哨兵放在瀑布流下方；進入視野（提前 600px）就補下一批
    const sentinel = container.createDiv('gn-wall-sentinel');
    if (this._wallIO) this._wallIO.disconnect();
    this._wallIO = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) drawNext();
    }, { root: container.closest('.gn-main') || null, rootMargin: '600px 0px' });

    /* 供 setActiveCard() 用：目標卡還沒被畫到時，補畫到它出現為止（2026-08-11）。
       ⚠️ 沒有這條的話，「開筆記自動定位」在超過一批的資料夾裡完全失效 ——
          卡片不在 DOM，cardElsFor() 回空陣列，scrollIntoView 根本沒有對象。
          批量是 40（手機）/ 120（桌機），而超過 150 / 300 就走虛擬牆，
          所以這裡最多補幾批，成本有上限。 */
    if (!this._chunkDrawers) this._chunkDrawers = [];   // 比照 _virtuals：beginWall 沒跑到也不炸
    this._chunkDrawers.push((wantPath) => {
      const idx = notes.findIndex((n) => n.file && n.file.path === wantPath);
      if (idx < 0) return false;
      while (drawn <= idx && drawn < notes.length) drawNext();
      return drawn > idx;
    });

    drawNext();                       // 第一批
    // ⚠️ 資料夾 ≤ 一批的量時，第一批就畫完 → drawNext 已把 _wallIO 收掉設 null，
    //    直接 .observe 會炸 "null is not an object"（且 render 中斷 → 手機點資料夾不跳欄）。
    if (this._wallIO) this._wallIO.observe(sentinel);
  }

  // 右欄：某則筆記的關係牆。沿用卡片牆的呈現，分「連結」與「反向連結」兩區
}

/* ===== Plugin ===== */

/* 全文搜尋（斷詞、摘要、高亮、GnSearchModal、GnSearchIndex）已搬到 search.js（2026-11-24）。
   search.js 不能反過來 require 這支（會循環依賴），所以它要用的 coverSrc、tagsOf、IMG_EXT
   在這裡注入。必須放在這個位置：IMG_EXT 是上方的 const，提早呼叫會撞到 TDZ 而丟 ReferenceError；
   而搜尋相關程式都在執行期（onload、渲染時）才會用到，模組載入到這裡時已經注入完成。 */
initSearch({ coverSrc, tagsOf, IMG_EXT });

class GalleryPlugin extends Plugin {
  async onload() {
    /* 狀態分兩處存（2026-09-30，完整說明見 statesync.js）：
         • data.json      ＝共用設定（資料夾順序、顏色、釘選…），跟著 vault 同步到每台裝置
         • 本機儲存空間   ＝這台裝置的檢視狀態（目前資料夾、展開了哪些、欄寬…）
       本機那份優先；升級後第一次執行還沒有 → 沿用 data.json 裡的（以前都存在那裡）。 */
    const disk = (await this.loadData()) || {};
    const localSaved = this.loadLocalState();
    this.state = Object.assign({ lastPath: '', cardWidth: 120, sort: 'new', folderOrder: {}, hiddenFolders: [], folderColors: {}, expandedFolders: [], treeWidth: 232, treeCollapsed: false, syncActive: true, leftMode: 'folder', activeTag: '', expandedTags: [], cardColors: {}, noPreviewFolders: [], folderLayouts: {}, favorites: [], pinnedCards: [], lang: '', openUnfocused: true, imageCardLayout: 'stacked', autoCardColor: false }, disk, localSaved ? splitState(localSaved).local : null);
    // 三方合併的基準：上次看到的磁碟內容（只含共用設定）
    this._syncBase = splitState(disk).shared;

    /* 回到前景 → 看一下 data.json 有沒有被別台裝置改過；退到背景 → 把還沒寫的先寫掉。
       Obsidian 偵測到外部變更時也會呼叫 onExternalSettingsChange()，但手機上 iCloud
       把新檔送達的時間點不一定會觸發它，所以自己再補看。
       iCloud 常常在 App 回到前景之後幾秒才送達 → 隔一下再看兩次。
       每次只是讀一個十幾 KB 的檔案，內容沒變就什麼都不做。 */
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { this.flushState(); return; }
      this.pullExternalState();
      clearTimeout(this._pullT1); clearTimeout(this._pullT2);
      this._pullT1 = setTimeout(() => this.pullExternalState(), 4000);
      this._pullT2 = setTimeout(() => this.pullExternalState(), 15000);
    };
    this.registerDomEvent(document, 'visibilitychange', onVisibility);
    this.registerDomEvent(window, 'focus', onVisibility);
    this.register(() => { clearTimeout(this._pullT1); clearTimeout(this._pullT2); });
    /* 關閉 Obsidian 走 'quit'（比照 linkcard.js）：加進 tasks 的非同步工作 Obsidian 會等它完成，
       比只靠 onunload（不被等待）可靠。寫出的內容與順序跟 onunload 同一套（flushPending），
       兩者先後觸發也只會排隊、不會並行寫同一個檔。API 不存在時安靜略過。 */
    try {
      this.registerEvent(this.app.workspace.on('quit', (tasks) => {
        if (tasks && typeof tasks.add === 'function') tasks.add(() => this.flushPending());
        else this.flushPending();
      }));
    } catch (e) {}
    setLang(this.state.lang || '');   // i18n：''=跟隨 Obsidian 介面語言

    // 註冊外掛專屬圖示（必須在 registerView / addRibbonIcon 之前）
    addIcon(GN_ICON_ID, GN_ICON_SVG);

    this.registerView(VIEW_TYPE, (leaf) => new GalleryView(leaf, this));

    this.addRibbonIcon(GN_ICON_ID, 'Gallery Navigator', () => this.activateView());

    /* 抽屜外觀同步：切分頁、開關抽屜、轉螢幕都要重算（見 syncDrawerSkin）。
       三個事件都掛：layout-change 抓分頁切換、active-leaf-change 抓焦點移動、
       resize 抓抽屜開合與轉向（抽屜是用寬度變化表現的，只靠前兩個會漏）。 */
    const syncSkin = () => this.syncDrawerSkin();
    this.registerEvent(this.app.workspace.on('layout-change', syncSkin));
    this.registerEvent(this.app.workspace.on('active-leaf-change', syncSkin));
    this.registerEvent(this.app.workspace.on('resize', syncSkin));
    this.app.workspace.onLayoutReady(syncSkin);

    this.addCommand({
      id: 'open-gallery-navigator',
      /* 2026-11-24：名稱不再含外掛名 —— Obsidian 會自動在前面加「Gallery Navigator: 」，
         以前會顯示成「Gallery Navigator: Open Gallery Navigator」。
         ⚠️ id 不可改：使用者的快捷鍵是綁在 id 上的。 */
      name: t('Open'),
      callback: () => this.activateView(),
    });
    // 懸浮搜尋：可在 設定→快捷鍵 綁快捷鍵；手機可加到工具列快捷按鈕
    this.addCommand({
      id: 'gn-search-popup',
      name: t('Search (popup)'),
      callback: () => new GnSearchModal(this.app, this).open(),
    });
    this.addSettingTab(new GallerySettingTab(this.app, this));

    /* ===== 搜尋索引 =====
       設計：不持久化。索引 4MB，但存成 JSON 會膨脹到 5~10MB，
       手機讀寫比「直接重建（0.6 秒）」還慢，而且要處理版本/失效/髒資料。
       → 惰性建立（第一次搜尋才建）＋ 增量更新，一個 session 只建一次。 */
    this.search = new GnSearchIndex(this.app);

    // 增量更新：改一篇只重索引那一篇（幾 ms），索引全程保持新鮮
    this.registerEvent(this.app.vault.on('modify', (f) => this.search.onFileModified(f)));
    // 'create' 延到 layout ready 後註冊：啟動期每個既有檔案都會發一次
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on('create', (f) => this.search.onFileChanged(f)));
    });
    this.registerEvent(this.app.vault.on('delete', (f) => this.search.onFileDeleted(f)));
    this.registerEvent(this.app.vault.on('rename', (f, old) => this.search.onFileRenamed(f, old)));

    // PDF 內文：借 text-extractor 擷取（它有持久快取，只需要跑一次；之後建索引就會自動吃到）
    this.addCommand({
      id: 'gn-search-extract-pdfs',
      name: t('Search: extract all PDF text (Text Extractor)'),
      callback: async () => {
        if (!this.search.teApi()) { new Notice(t('Text Extractor plugin is required to extract PDF text')); return; }
        const n = new Notice(t('Extracting PDF text… (large files may take a while)'), 0);
        const r = await this.search.extractAllPdfs((done, total) => n.setMessage(t('Extracting PDF text… {{done}}/{{total}}', { done, total })));
        n.hide();
        if (r.ok) new Notice(t('{{total}} PDFs — text extracted from {{withText}}', { total: r.total, withText: r.withText }), 6000);
        else new Notice('❌ ' + r.reason);
      },
    });

    this.addCommand({
      id: 'gn-search-rebuild',
      name: t('Search: rebuild index'),
      callback: async () => {
        this.search.ready = false;
        const n = new Notice(t('Rebuilding index…'), 0);
        const r = await this.search.ensureReady((done, total) => n.setMessage(t('Rebuilding index… {{done}}/{{total}}', { done, total })));
        n.hide();
        if (r) new Notice(t('{{files}} files · {{tokens}} tokens · {{ms}}ms', { files: r.files, tokens: r.tokens.toLocaleString(), ms: r.ms }), 5000);
      },
    });

    // 連結預覽持久快取索引（筆記路徑 → og:image 下載到 og-cache/ 的檔名）
    this._ogIndex = {};
    this._ogLoaded = this.loadOgIndex();   // 存起來：閒置清掃一定要等它完成才能動手

    // 圖片長寬比索引（資源路徑 → [w, h]）：讓卡片在圖片載入前就把高度佔好
    this._dimIndex = {};
    this.loadDimIndex();

    // 卡片實測高度索引：長寬比算不出「標題／預覽折幾行」，這份補上那一段
    this._cardH = {};
    this.loadCardHeights();

    // 縮圖快取：卡片牆不再直接解碼原圖（見 thumbs.js 開頭的說明）
    this.thumbs = new ThumbCache(this);
    this.thumbs.load();

    /* og 圖抓取與 PDF 解析的併發閘（見檔案上方 TaskGate）。
       手機記憶體與頻寬都更緊，各降一級。 */
    const isMobileUI = document.body.classList.contains('is-mobile');
    this.ogGate = new TaskGate(isMobileUI ? 2 : 3);    // 網路 I/O 為主
    this.pdfGate = new TaskGate(isMobileUI ? 1 : 2);   // readBinary + pdfjs 解碼，最吃記憶體

    // 長寬比預取：開資料夾時在背景把整批的長寬比補齊，總高度才能一次算準（見 dims.js）
    this.dimPrefetch = new DimPrefetcher(this);

    // 檔案增刪/改名時，若 View 開著就重畫
    // 檔案結構變了 → 資料夾檔案數快取失效（只有增刪改名會影響，內容修改不會）
    // 筆記內容變動 → 只清那一筆封面快取（見 itemFromFile 上方說明）
    this.registerEvent(this.app.metadataCache.on('changed', (f) => invalidateCoverCache(f && f.path)));
    const onVaultChange = () => {
      invalidateFolderCounts();
      invalidateCoverCache();      // 結構變動：封面可能指向被改名/刪除的檔案 → 整份清掉
      this.refreshViews();
    };
    // 'create' 延到 layout ready 後註冊：啟動期數千次回呼會反覆清快取、順延 debounce
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on('create', onVaultChange));
    });
    /* 刪除／改名時同步回收 og 圖與兩份索引。
       以前兩份索引都以路徑為 key、卻沒人在檔案消失時清掉 → 圖檔與索引項永久成為孤兒。 */
    this.registerEvent(this.app.vault.on('delete', (f) => { this.forgetCachedFor(f && f.path); onVaultChange(); }));
    this.registerEvent(this.app.vault.on('rename', (f, oldPath) => { this.renameCachedFor(f && f.path, oldPath); onVaultChange(); }));
    /* 任何來源的改名／搬移都要保住設定（2026-08-18）。
       外掛自己的改名路徑（_commitFolderRename / moveItem）本來就會呼叫，但那只涵蓋
       「從畫廊操作」。使用者在**原生檔案總管**改名、其他外掛搬檔、或 iCloud/Sync 同步
       進來的變動都走不到那裡 —— 少了這條監聽，那些情況照樣會把資料夾丟到該層最後面。
       對已 remap 過的路徑是 no-op（探測不到命中就直接 return），重複呼叫安全。 */
    this.registerEvent(this.app.vault.on('rename', (f, oldPath) => {
      if (!f || !oldPath) return;
      if (!this.remapPathState(oldPath, f.path)) return;
      // view 的暫態（目前資料夾、多選、錨點）不在 state 裡，要各自搬
      this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => {
        const view = leaf.view;
        if (view instanceof GalleryView) view.remapViewPaths(oldPath, f.path);
      });
    }));

    /* 啟動後排一次閒置清掃（只做一次，不常駐）：
       og-cache 是整個外掛唯一「只會一直長大」的快取，thumb-cache 的 prune 以前也只有
       設定頁手動觸發。vault 在 iCloud 上時，幾千個沒人用的小檔會一直吃同步額度。
       ⚠️ 一定要等索引載入完成才掃，否則 keep 集合是空的 → 會把圖全刪光。 */
    this.app.workspace.onLayoutReady(() => {
      let alive = true;
      this.register(() => { alive = false; });
      const idle = window.requestIdleCallback ? window.requestIdleCallback.bind(window) : ((fn) => setTimeout(fn, 3000));
      idle(async () => {
        if (!alive) return;
        try {
          await this._ogLoaded;
          if (!alive) return;
          await this.pruneOgCache();
          if (alive && this.thumbs) await this.thumbs.prune();
        } catch (e) {}
      });
    });

    // （2026-07-31 移除）imgSrcOf / buildImageMenu / IMG_AREAS 與手機長按選單：
    //   圖片選單改走 setupImageFileMenu() 的 file-menu，桌機右鍵與手機長按都由
    //   Obsidian 原生選單承接。舊的長按計時器會在原生選單之前先彈出自己那一份，
    //   使用者會看到「先舊選單、再新選單」兩層，所以整組拿掉。

    // 點筆記內的 #標籤 → 開畫廊標籤模式（2026-07-19；Cmd/Ctrl+點 = 保留原生全域搜尋）
    this.registerDomEvent(document, 'click', (evt) => {
      if (evt.metaKey || evt.ctrlKey) return;
      const el0 = evt.target;
      if (!(el0 instanceof Element)) return;
      let tag = null;
      const a = el0.closest('a.tag');                       // 閱讀模式
      if (a) {
        tag = (a.getAttribute('href') || a.textContent || '').replace(/^#/, '');
      } else {
        const cm = el0.closest('.cm-hashtag');              // Live Preview（hashtag 拆成相鄰 span）
        if (cm) {
          const parts = [cm];
          let p = cm;
          while (p.previousElementSibling && p.previousElementSibling.classList.contains('cm-hashtag')) { p = p.previousElementSibling; parts.unshift(p); }
          p = cm;
          while (p.nextElementSibling && p.nextElementSibling.classList.contains('cm-hashtag')) { p = p.nextElementSibling; parts.push(p); }
          tag = parts.map((x) => x.textContent).join('').replace(/^#/, '');
        }
      }
      if (!tag) return;
      evt.preventDefault();
      evt.stopPropagation();
      this.openGalleryTag(tag);
    }, true);

    // 桌機右鍵改走 file-menu（見 setupImageFileMenu）——
    // 以前這裡攔 document 的 contextmenu 再 preventDefault，但 Obsidian 自己的
    // 處理器掛在更內層、先跑完就把原生選單顯示出來了，這段等於從來沒生效過。
    // 而且劫持原生選單是上架審查的減分項，所以直接拿掉，改成把項目「加進」原生選單。
    this.setupImageFileMenu();
    this.setupFolderFileMenu();

    // 原生 lightbox（Obsidian 1.13+）補上動作膠囊
    this.setupLightboxActions();

    // Canvas：圖片節點右鍵 → 轉成內嵌該圖的筆記（見 canvasnote.js）
    setupCanvasImageToNote(this, InputModal);

  }

  // 筆記內的 <img> 對應回 vault 檔案（本機圖才有；外部網址圖回 null）
  /* 交換圖片（2026-07-20）：把「筆記裡指向 oldFile 的那個嵌入」換成 newFile。
     ⚠️ 不能用字串盲取代——同一則筆記可能嵌入同一張圖多次，也可能有 ![[a.png|300]] / ![alt](path) 多種語法。
     做法：用 metadataCache 的 embeds 取得**精確位置**（position.start.offset / position.end.offset），只改那一段；
     並保留原本的顯示參數（|300 之類）與語法形式（wiki / markdown）。
     nth = 這是該筆記裡「第幾個指向 oldFile 的嵌入」（由 DOM 推算，見 imgEmbedIndex）。
     2026-11-24：之前讀的是 position.offset.start（不存在的屬性），每次都丟例外 →「交換失敗」。
       改成正確的 position.start.offset；寫入改用 vault.process，在回呼裡對「當下讀到的內容」替換，
       並先確認那段仍是指向舊圖的嵌入（偏移量來自上次解析，檔案若已被改過就會錯位），
       不符就整個放棄——比照 renameTagInBody，寧可不改也不要改壞內文。 */
  async swapImage(note, oldFile, newFile, nth) {
    try {
      const cache = this.app.metadataCache.getFileCache(note) || {};
      const embeds = (cache.embeds || []).filter((e) => {
        const lp = String(e.link || '').split('#')[0].split('|')[0].trim();
        const f = this.app.metadataCache.getFirstLinkpathDest(lp, note.path);
        return f && f.path === oldFile.path;
      });
      if (!embeds.length) { new Notice(t('Could not locate this image in the note')); return; }
      const target = embeds[Math.min(nth || 0, embeds.length - 1)];
      const pos = target.position || {};
      const from = pos.start && pos.start.offset;
      const to = pos.end && pos.end.offset;
      if (typeof from !== 'number' || typeof to !== 'number' || to <= from) {
        new Notice(t('Could not locate this image in the note')); return;
      }
      const oldLp = String(target.link || '').split('#')[0].split('|')[0].trim();

      // 沿用原本的顯示參數（|300、|left 之類）
      const pipe = String(target.link || '').includes('|')
        ? '|' + String(target.link).split('|').slice(1).join('|')
        : '';
      // 新的連結文字：用官方 API，同名檔會自動帶路徑避免撞名
      const linktext = this.app.metadataCache.fileToLinktext(newFile, note.path);

      // 確認切出來的那段真的是「指向舊圖的嵌入」：以 ![ 開頭，且含舊圖的連結文字
      // （markdown 語法的路徑可能是 %20 編碼過的，解碼後再比一次）
      const looksRight = (seg) => {
        if (!seg.startsWith('![')) return false;
        if (target.original && seg === target.original) return true;
        if (!oldLp) return false;
        if (seg.includes(oldLp)) return true;
        try { return decodeURI(seg).includes(oldLp); } catch (e) { return false; }
      };
      const rewrite = (data) => {
        const orig = data.slice(from, to);
        if (!looksRight(orig)) return null;      // 快取過期，位置已不對
        // 維持原語法形式：![alt](path) 保持 markdown、其餘用 wikilink
        const isMd = /^!\[[^\]]*\]\(/.test(orig);
        const replacement = isMd
          ? '![' + (orig.match(/^!\[([^\]]*)\]/) || ['', ''])[1] + '](' + encodeURI(linktext) + ')'
          : '![[' + linktext + pipe + ']]';
        return data.slice(0, from) + replacement + data.slice(to);
      };

      let ok = true;
      if (this.app.vault.process) {
        await this.app.vault.process(note, (data) => { const r = rewrite(data); if (r === null) { ok = false; return data; } return r; });
      } else {
        const data = await this.app.vault.read(note);
        const r = rewrite(data);
        if (r === null) ok = false; else await this.app.vault.modify(note, r);
      }
      if (!ok) { new Notice(t('The note changed since it was last indexed — reopen it and try again')); return; }
      new Notice(t('Swapped to {{name}}', { name: newFile.name }));
    } catch (e) {
      new Notice(t('Swap failed: {{msg}}', { msg: e && e.message ? e.message : e }));
    }
  }

  /* 這張 <img> 是筆記裡「第幾個指向同一個檔案的嵌入」——交換時才不會改到別張。
     閱讀檢視：同 src 的 .internal-embed 依 DOM 順序數。數不出來就回 0（改第一個）。 */
  /* 把 GN 的圖片功能掛進 Obsidian 原生的檔案選單（筆記內右鍵圖片、檔案總管右鍵圖檔都會觸發）。
     這是 Text Extractor、Claudian 用的同一個 API —— 加進去，而不是取代掉原生選單。
     只加「原生沒有」的三項；複製圖片、刪除、在 Finder 顯示原生本來就有，重複只是噪音。 */
  setupImageFileMenu() {
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFile) || !IMG_EXT.test(file.path)) return;

      const img = this.findImgEl(file);          // 畫面上這張圖的 <img>（找不到＝不在目前筆記裡）
      const note = this.app.workspace.getActiveFile();

      // ① 圖片預覽：peek 需要真正的 DOM 元素來收集同一篇的圖做 ← → 導覽，
      //    所以只在圖確實顯示於畫面上時提供。
      if (img && this.peek && this.state.enablePeek !== false) {
        menu.addItem((i) => i.setTitle(t('Peek image')).setIcon('scan-eye')
          .onClick(() => { try { this.peek.open(img); } catch (e) {} }));
      }

      // ③ 交換圖片：要改寫來源筆記，所以必須確定「這張圖真的被目前這篇引用」——
      //    否則在檔案總管右鍵時會去改到一篇不相干的筆記。
      if (note && note.extension === 'md' && this.noteEmbeds(note, file)) {
        menu.addItem((i) => i.setTitle(t('Swap image…')).setIcon('image-plus')
          .onClick(() => {
            const nth = img ? this.imgEmbedIndex(img, file) : 0;   // 沒有 DOM 就換第一個
            new SwapImageModal(this.app, file, (picked) => this.swapImage(note, file, picked, nth)).open();
          }));
      }
    }));
  }

  /* 資料夾右鍵 →「在畫廊開啟」。
     為什麼走 file-menu 而不是自己攔點擊（2026-08-06）：
       分頁標題列那排原生路徑麵包屑（.view-header-breadcrumb），左鍵是寫死的
       「在核心檔案總管裡展開該資料夾」，那個 listener 拿不到參照、無法移除，
       要擋只能在捕獲階段 stopPropagation —— 等於默默拿掉使用者本來就有的核心功能，
       而且會波及同一個元素上的原生右鍵與拖曳。
       但原生麵包屑的**右鍵**最後會呼叫
         workspace.trigger('file-menu', menu, folder, 'file-explorer-context-menu')
       （已從 obsidian-1.13.4.asar 確認），所以掛這個公開事件就能接到那個 TFolder：
       零 DOM 依賴、不攔截任何原生行為、registerEvent 會自動清理。
       同一項也會出現在檔案總管的資料夾右鍵，順便涵蓋。 */
  setupFolderFileMenu() {
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFolder)) return;
      menu.addItem((i) => i.setTitle(t('Open in Gallery Navigator')).setIcon(GN_ICON_ID)
        .onClick(async () => {
          await this.activateView();
          const path = file.path && file.path !== '/' ? file.path : '';
          // 展開祖先，選到的資料夾在左樹才看得到（同 syncToFile 的做法）
          const expanded = new Set(this.state.expandedFolders || []);
          let acc = '';
          for (const seg of (path ? path.split('/') : [])) {
            acc = acc ? acc + '/' + seg : seg;
            expanded.add(acc);
          }
          this.state.expandedFolders = [...expanded];
          this.state.leftMode = 'folder';   // 標籤模式下也要切回資料夾模式，否則導覽沒有意義
          for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
            const v = leaf.view;
            if (v instanceof GalleryView) {
              v._searchOn = false; v._searchQ = '';   // 搜尋牆顯示中的話先收掉，不然看不到資料夾
              v.navigate(path);
            }
          }
        }));
    }));
  }

  /* ── 原生 lightbox 的動作膠囊（2026-07-31）──
     Obsidian 1.13 點圖片會開一個 div.lightbox（app.js 是 activeDocument.body.appendChild），
     但它沒有「複製 / 在 Finder 顯示 / 找相似」這些動作。這裡在它出現時補一條底部膠囊，
     外觀沿用 Image Peek 手機版那顆。

     ⚠️ Obsidian 沒有給 lightbox 任何擴充 API，只能靠 MutationObserver 認私有 class。
        1.12→1.13 就整套換過一次（舊的 .mod-image-lightbox 已成廢棄 CSS），
        所以這裡全程防禦性寫法：認不得就安靜不做，絕不拋錯、不影響原生行為。
        observer 只看 body 的直接子節點（不開 subtree），成本極低。 */
  setupLightboxActions() {
    const LB = 'lightbox';
    const build = (lb) => {
      if (this.state.enableLightboxActions === false) return;
      /* ⚠️ 排除**本外掛自己的 Peek 覆層**（2026-08-11）。它為了對齊外觀也掛著 .lightbox
         （peek.ts 的 `image-peek-overlay lightbox`），同樣是 body 的直接子節點，
         內部的 .qp-stage 又掛著 .lightbox-media → 下面兩道檢查全都會通過。
         不排除的話，每開一次 Canvas 預覽就會多注一條膠囊到自己身上，
         跟它自己的動作列與頁碼疊在一起。 */
      if (lb.classList.contains('image-peek-overlay')) return;
      if (lb.querySelector('.gn-lb-actions')) return;          // 已經加過
      const media = lb.querySelector('.lightbox-media');
      if (!media) return;                                      // 結構不認得 → 放棄

      // 每次點擊都重新讀當下的 img：lightbox 可左右換圖，不能把檔案抓死
      const curImg = () => lb.querySelector('.lightbox-media img');
      const curFile = () => { const im = curImg(); return im ? this.imgToVaultFile(im) : null; };

      const bar = lb.createDiv('gn-lb-actions');
      const add = (icon, label, onClick) => {
        const b = bar.createDiv({ cls: 'gn-lb-btn', attr: { 'aria-label': label } });
        setIcon(b, icon);
        b.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();   // 不要讓點擊穿透到背景（背景點擊＝關閉 lightbox）
          try { onClick(); } catch (err) { new Notice(t('Action failed: {{msg}}', { msg: err.message })); }
        });
      };

      add('copy', t('Copy image'), () => {
        const im = curImg();
        if (im) this.copyImage(im.currentSrc || im.src);
      });

      // 只有 vault 內的圖才有實體檔案可以定位
      if (typeof this.app.showInFolder === 'function' && curFile()) {
        add('folder', t('Reveal in system explorer'), () => {
          const f = curFile();
          if (f) this.app.showInFolder(f.path);
        });
      }
    };

    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType === 1 && n.classList && n.classList.contains(LB)) {
            try { build(n); } catch (e) {}
          }
        }
      }
    });
    // lightbox 是 body 的直接子節點 → 不開 subtree，避免監聽整個 app 的 DOM 變動
    try { obs.observe(activeDocument.body, { childList: true }); } catch (e) {}
    this.register(() => obs.disconnect());
  }

  /* 目前畫面上對應到這個 vault 檔案的 <img>（沒有就回 null） */
  findImgEl(file) {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const root = view && view.containerEl;
    if (!root) return null;
    for (const el of Array.from(root.querySelectorAll('img'))) {
      const f = this.imgToVaultFile(el);
      if (f && f.path === file.path) return el;
    }
    return null;
  }

  /* 這篇筆記有沒有嵌入這個檔案（用 metadataCache，不必讀檔） */
  noteEmbeds(note, file) {
    const cache = this.app.metadataCache.getFileCache(note) || {};
    return (cache.embeds || []).some((e) => {
      const lp = String(e.link || '').split('#')[0].split('|')[0].trim();
      const f = lp && this.app.metadataCache.getFirstLinkpathDest(lp, note.path);
      return f && f.path === file.path;
    });
  }

  imgEmbedIndex(img, oldFile) {
    try {
      const root = img.closest('.markdown-preview-view, .markdown-reading-view, .markdown-source-view, .cm-content');
      if (!root) return 0;
      const emb = img.closest('.internal-embed, .image-embed');
      if (!emb) return 0;
      const all = Array.from(root.querySelectorAll('.internal-embed, .image-embed')).filter((el) => {
        const lp = String(el.getAttribute('src') || '').split('#')[0].split('|')[0].trim();
        if (!lp) return false;
        const af = this.app.workspace.getActiveFile();
        const f = this.app.metadataCache.getFirstLinkpathDest(lp, af ? af.path : '');
        return f && f.path === oldFile.path;
      });
      const i = all.indexOf(emb);
      return i < 0 ? 0 : i;
    } catch (e) { return 0; }
  }

  imgToVaultFile(img) {
    const af = this.app.workspace.getActiveFile();
    // 1) 閱讀檢視嵌入：用 embed 的 src 屬性解 linkpath
    const emb = img.closest('.internal-embed, .image-embed');
    const link = emb && emb.getAttribute('src');
    if (link) {
      const f = this.app.metadataCache.getFirstLinkpathDest(link.split('#')[0].split('|')[0], af ? af.path : '');
      if (f) return f;
    }
    // 2) 從 resource path 反推 vault 相對路徑（桌機）
    try {
      const a = this.app.vault.adapter;
      const base = a && typeof a.getBasePath === 'function' ? a.getBasePath() : '';
      let p = decodeURIComponent(img.currentSrc || img.src || '').replace(/^\w+:\/\/[^/]+/, '').split('?')[0];
      if (base && p.startsWith(base)) p = p.slice(base.length);
      p = p.replace(/^\/+/, '');
      const f = p && this.app.vault.getAbstractFileByPath(p);
      if (f) return f;
    } catch (e) {}
    return null;
  }

  // 複製圖片點陣圖到剪貼簿（一律轉 PNG，相容性最好）
  async copyImage(src) {
    try {
      const blob = await new Promise((resolve, reject) => {
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.onload = () => {
          const c = document.createElement('canvas');
          c.width = im.naturalWidth; c.height = im.naturalHeight;
          c.getContext('2d').drawImage(im, 0, 0);
          c.toBlob((b) => b ? resolve(b) : reject(new Error('toBlob failed')), 'image/png');
        };
        im.onerror = () => reject(new Error(t('Failed to load image')));
        im.src = src;
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      new Notice(t('Image copied'));
    } catch (e) {
      new Notice(t('Failed to copy image: {{msg}}', { msg: e && e.message ? e.message : e }));
    }
  }

  refreshViews() {
    // 去抖：檔案增刪改名常一次一批，合併成一次重畫
    clearTimeout(this._refreshT);
    this._refreshT = setTimeout(() => {
      this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => {
        const view = leaf.view;
        if (!(view instanceof GalleryView) || view.drag) return;
        /* 手機排序拖曳中：不能現在重畫（會把手指底下的把手換掉），記下來放開後補畫。
           pullExternalState（回到前景第 4／15 秒讀別台裝置的設定）、_persistNow、
           iCloud 同步進檔觸發的 vault 事件都走這裡，一處擋住就全部涵蓋。 */
        if (view._treeReordering) {
          view._reorderDeferred = Object.assign(view._reorderDeferred || {}, { render: true });
          return;
        }
        /* 畫廊收在側欄、或所在分頁沒被選到時（display:none → clientWidth 0），
           重建工具列＋左樹＋首批卡片的 DOM 成本是白付的：Masonry 會因為量不到寬度
           提早 return，排版根本沒做。ig-sync 一次下載 50 張圖就是 50 批白工。
           改成記個旗標，等它真的被顯示出來（onResize）再畫。 */
        if (view.contentEl && view.contentEl.clientWidth > 0) view.render();
        else view._needsRender = true;
      });
    }, 150);
  }

  /* 手機：畫廊是「作用中的抽屜分頁」時，把抽屜外觀統一成畫廊的底色（2026-08-14）。
     實際樣式全在 gallery.css 的 body.gn-drawer-skin 區塊，這裡只負責掛/拆 class。

     ⚠️ 用 class 而不是 CSS 的 :has(> .gn-root)：上架審查禁止 :has()（2026-07-31 已全清）。
     ⚠️ 判定用 contentEl.clientWidth > 0 ——「看得見」比「是不是 active leaf」可靠：
        抽屜關著、或畫廊在別的分頁後面時都是 0，正好就是不該套用的時機。
     ⚠️ 只在手機掛。桌機的畫廊不在抽屜裡，套上去只會亂改側欄。 */
  syncDrawerSkin() {
    // 這個檔案一律用 body class 判平台（Platform 沒有 import，見檔頭 require）
    const want = document.body.classList.contains('is-mobile')
      && this.state.mobileDrawerSkin !== false
      && this.app.workspace.getLeavesOfType(VIEW_TYPE)
        .some((l) => l.view && l.view.contentEl && l.view.contentEl.clientWidth > 0);
    document.body.toggleClass('gn-drawer-skin', !!want);
  }

  // 去抖寫檔：連續操作（釘選/上色/展開…）只寫一次 data.json，減少 iCloud 寫入
  /* 路徑改變（改名／搬移）後，把所有「拿路徑當 key」的設定一起搬到新路徑。
     （2026-08-18）在此之前只有 _commitFolderRename 手動 remap expandedFolders，
     moveItem 連那個都沒做 —— 改名或拖拉搬移一次，該資料夾的顏色、自訂圖示、隱藏狀態、
     最愛、版型、手動排序全部掉回預設，夾內筆記的卡片底色與置頂也一起消失。

     放在 plugin 而不是 view，因為 vault 的 rename 事件必須能無條件呼叫它 ——
     使用者在**原生檔案總管**改名時，畫廊檢視可能根本沒開著，掛在 view 上就漏了。

     prefix 比對一次涵蓋三種對象：
       • 資料夾自己          p === oldPath
       • 所有子孫資料夾      p 以 oldPath + '/' 開頭
       • 夾內所有檔案        同上（cardColors / pinnedCards 記的是檔案路徑）
     用 oldPath + '/' 而不是純字串開頭，Design 改名才不會誤傷 DesignX。

     ⚠️ 新增「以路徑當 key」的 state 時，記得回來把欄位名加進下面的清單。
     回傳 true ＝ 真的動到東西（呼叫端據此決定要不要存檔／重畫）。 */
  remapPathState(oldPath, newPath) {
    if (!oldPath || !newPath || oldPath === newPath) return false;
    const st = this.state;
    const hit = (p) => typeof p === 'string' && (p === oldPath || p.startsWith(oldPath + '/'));
    const remap = (p) => (hit(p) ? newPath + p.slice(oldPath.length) : p);

    /* 先探一次有沒有命中再動手。這支現在掛在 vault 的 rename 事件上，
       任何一個檔案改名都會進來 —— 絕大多數跟本外掛的設定無關，
       不先擋掉就變成每次改名都白重建七八個物件、還多寫一次 data.json。 */
    const dicts = ['folderColors', 'folderIcons', 'folderLayouts', 'cardColors'];
    const lists = ['expandedFolders', 'hiddenFolders', 'noPreviewFolders', 'pinnedCards'];
    let touched = hit(st.lastPath);
    if (!touched) for (const k of dicts) { const s = st[k]; if (s && typeof s === 'object' && Object.keys(s).some(hit)) { touched = true; break; } }
    if (!touched) for (const k of lists) { if (Array.isArray(st[k]) && st[k].some(hit)) { touched = true; break; } }
    if (!touched && Array.isArray(st.favorites)) touched = st.favorites.some((f) => f && hit(f.path));
    if (!touched && st.folderOrder && typeof st.folderOrder === 'object') {
      touched = Object.keys(st.folderOrder).some((par) =>
        hit(par) || (Array.isArray(st.folderOrder[par]) && st.folderOrder[par].some(hit)));
    }
    if (!touched) return false;

    // ① key 是路徑的字典
    for (const k of dicts) {
      const src = st[k];
      if (!src || typeof src !== 'object') continue;
      const out = {};
      for (const p of Object.keys(src)) out[remap(p)] = src[p];
      st[k] = out;
    }
    // ② 純路徑清單
    for (const k of lists) {
      if (Array.isArray(st[k])) st[k] = st[k].map(remap);
    }
    // ③ 最愛：物件陣列，只換 path，type 不動（複製一份，別改到原物件）
    if (Array.isArray(st.favorites)) {
      st.favorites = st.favorites.map((f) =>
        (f && hit(f.path) ? Object.assign({}, f, { path: remap(f.path) }) : f));
    }
    /* ④ folderOrder 最麻煩：key 是「父層路徑」、value 是「子資料夾路徑清單」，
          兩邊都藏著舊路徑。少換任何一邊，orderFolders() 就查不到索引而回 Infinity，
          那個資料夾會被扔到該層的最後面 —— 這正是「改名後跳位置」的原因。 */
    if (st.folderOrder && typeof st.folderOrder === 'object') {
      const out = {};
      for (const par of Object.keys(st.folderOrder)) {
        const list = st.folderOrder[par];
        out[remap(par)] = Array.isArray(list) ? list.map(remap) : list;
      }
      st.folderOrder = out;
    }
    // ⑤ 上次開著的資料夾：漏了它，重開 Obsidian 會落回 root
    if (hit(st.lastPath)) st.lastPath = remap(st.lastPath);
    this.saveState();
    return true;
  }

  saveState() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => { this._saveT = null; this.persistState(); }, 400);
    return Promise.resolve();
  }

  /* ===== 狀態的實際讀寫（2026-09-30，說明見 statesync.js）===== */

  // 這台裝置自己的儲存空間（Obsidian 1.8.7 起提供；舊版沒有 → 退回全部寫進 data.json）
  hasLocalStore() {
    return typeof this.app.loadLocalStorage === 'function' && typeof this.app.saveLocalStorage === 'function';
  }
  loadLocalState() {
    if (!this.hasLocalStore()) return null;
    try {
      let v = this.app.loadLocalStorage(LOCAL_STATE_KEY);
      if (typeof v === 'string') v = JSON.parse(v);
      return isPlainObject(v) ? v : null;
    } catch (e) { return null; }
  }
  saveLocalState(local) {
    if (!this.hasLocalStore()) return false;
    try { this.app.saveLocalStorage(LOCAL_STATE_KEY, local); return true; } catch (e) { return false; }
  }

  // 讀寫 data.json 的工作排成一列，避免「存檔」與「拉取外部變更」交錯時互相踩到
  queueState(fn) {
    this._stateQ = (this._stateQ || Promise.resolve()).then(fn)
      .catch((e) => console.error('[Gallery Navigator] state sync failed', e));
    return this._stateQ;
  }

  persistState() { return this.queueState(() => this._persistNow()); }

  // 去抖窗裡還有沒寫的 → 立刻寫（退到背景、卸載時用）
  flushState() {
    if (!this._saveT) return Promise.resolve();
    clearTimeout(this._saveT);
    this._saveT = null;
    return this.persistState();
  }

  async _persistNow() {
    const { shared, local } = splitState(this.state);
    const canLocal = this.saveLocalState(local);
    /* 共用設定沒動 → 完全不碰 data.json。
       換資料夾、展開收合、捲左欄都只改檢視狀態，以前每一次都整檔重寫、觸發一次同步。 */
    if (canLocal && deepEqual(shared, this._syncBase)) return;

    // 寫之前先看磁碟：別台裝置可能已經改過，不能拿記憶體裡的舊值整包蓋回去
    let disk = null;
    try { disk = await this.loadData(); } catch (e) {}
    const remote = disk ? splitState(disk) : null;
    const m = mergeShared(this._syncBase, shared, remote && remote.shared);
    const applied = m.fromRemote && this.applySharedState(m.merged, shared);
    if (m.needsWrite || !canLocal) {
      /* data.json 裡舊的檢視狀態欄位原樣留著、不再更新：
         萬一退回舊版外掛，至少不會整個變回預設值。 */
      await this.saveData(canLocal
        ? Object.assign({}, remote ? remote.local : local, m.merged)
        : Object.assign({}, m.merged, local));
    }
    this._syncBase = m.merged;
    if (applied) this.refreshViews();
  }

  /* data.json 被別台裝置（或同步服務）改過 → 把對方的變更合併進來並重畫。 */
  pullExternalState() {
    return this.queueState(async () => {
      let disk = null;
      try { disk = await this.loadData(); } catch (e) { return; }
      if (!disk) return;
      const remote = splitState(disk).shared;
      if (deepEqual(remote, this._syncBase)) return;   // 磁碟上沒有新東西
      const { shared } = splitState(this.state);
      const m = mergeShared(this._syncBase, shared, remote);
      this._syncBase = remote;
      if (m.fromRemote && this.applySharedState(m.merged, shared)) this.refreshViews();
      if (m.needsWrite) this.saveState();              // 本機還有沒寫出去的變更 → 補寫
    });
  }
  // Obsidian 偵測到 data.json 被外部修改時會呼叫（沒定義這個方法就不會通知）
  onExternalSettingsChange() { return this.pullExternalState(); }

  /* 把合併結果套回記憶體裡的狀態。snapshot ＝合併當下拍的本機快照。
     只動「合併後和快照不同」的欄位；而且該欄位現在的值若已經不是快照那時的樣子
     （等磁碟 I/O 的那幾毫秒使用者又改了）就不蓋，留給下一輪合併處理。
     物件型欄位就地更新、不換掉物件本身：Peek / Link Cards 模組手上握著
     state.peek / state.linkcard 的參照，整個換掉它們就讀不到新值了。
     回傳 true ＝真的有東西變了。 */
  applySharedState(merged, snapshot) {
    let changed = false;
    for (const k of Object.keys(merged)) {
      if (deepEqual(merged[k], snapshot[k])) continue;
      const cur = this.state[k];
      if (!deepEqual(cur, snapshot[k])) continue;
      const next = cloneState(merged[k]);
      if (isPlainObject(cur) && isPlainObject(next)) {
        for (const kk of Object.keys(cur)) delete cur[kk];
        Object.assign(cur, next);
      } else {
        this.state[k] = next;
      }
      changed = true;
    }
    return changed;
  }

  /* 圖片長寬比索引：去查詢字串的資源路徑 → [w, h]。
     用途是在圖片**載入前**就把卡片高度佔好（img 設 aspect-ratio），
     否則每張圖載完都會改變卡片高度 → 觸發一次 O(全部卡片) 的瀑布流重排。
     捲過兩千張之後，這等於每張新圖都要重排兩千張，是滾動掉幀的主因。
     只存兩個數字，一萬張圖約 300KB，跟 og 索引同一個資料夾。 */
  dimIndexPath() { return this.ogCacheDir() + '/dims.json'; }
  async loadDimIndex() {
    try {
      const a = this.app.vault.adapter;
      const p = this.dimIndexPath();
      if (!(await a.exists(p))) return;
      const raw = JSON.parse(await a.read(p)) || {};

      /* 丟掉舊版留下的 app:// key。
         那版拿資源網址當 key，而網址含每次啟動都會變的權杖 —— 那些 key
         從寫下的那一刻就注定對不上，只會愈積愈多（實測 898 筆幾乎全是廢的）。
         這裡順手清掉，不留給使用者一個永遠長大的垃圾檔。 */
      let dropped = 0;
      for (const k of Object.keys(raw)) {
        if (k.startsWith('app://')) { delete raw[k]; dropped++; }
      }
      this._dimIndex = raw;
      if (dropped) this.saveDimIndex();
    } catch (e) { this._dimIndex = {}; }
  }
  /* 長寬比索引落地。
     ⚠️ 這是「整份 stringify + 整檔重寫」，而呼叫端是 dims.js 的預取器：
        開一個 4000 張的資料夾，每解析出一張就叫一次。舊寫法用 trailing debounce
        （每次都把計時器往後推），預取期間變動是連續的 → 反而一路被順延到最後，
        中途當掉就整批白做；而每次真的寫出去又是整份幾百 KB。

     改成「累積門檻 + 固定窗 + 閒置時才寫」：
       • 每次呼叫只累加待寫筆數，不重排計時器（固定窗，不會被一直順延）
       • 到期時若瀏覽器有 requestIdleCallback，就等主執行緒閒下來才 stringify
       • onunload 由 flushDimIndex() 補寫，不會掉資料 */
  saveDimIndex() {
    this._dimDirty = (this._dimDirty || 0) + 1;
    if (this._dimSaveT) return;
    // 累積夠多筆就縮短等待（大批預取時每 ~1.5 秒落地一次），零星變動則等久一點
    const wait = this._dimDirty >= 50 ? 1500 : 4000;
    this._dimSaveT = setTimeout(() => {
      this._dimSaveT = 0;
      const run = () => { this._writeDimIndex().catch(() => {}); };
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(run, { timeout: 2000 });
      } else {
        run();
      }
    }, wait);
  }

  // 還有沒寫出去的變更就立刻寫（onunload 用）
  async flushDimIndex() {
    if (this._dimSaveT) { clearTimeout(this._dimSaveT); this._dimSaveT = 0; }
    if (this._dimDirty) await this._writeDimIndex();
  }

  /* ===== 卡片高度索引（2026-08-12）=====
   *
   * 為什麼長寬比還不夠：長寬比只能算出**圖片區**的高度，算不出「標題折幾行、
   * 內文預覽折幾行」。這兩者的變異合計可達 100px（title clamp 3 行 × 16.9px
   * ＋ preview clamp 5 行 × 17.25px），遠超過虛擬牆的 6px 容差 —— 每張卡第一次
   * 被量到就會觸發一次重排。這是「捲動時畫面一直在對位」最後的殘留來源。
   *
   * 高度是**渲染結果**，會隨欄寬與版型改變，所以不能像長寬比那樣無條件沿用。
   * 但欄寬與版型對整面牆是共用的 → 存成「檔案層級的版本戳」最省：
   *   { v, colW, layout, h: { 筆記路徑: [高度, mtime] } }
   * 版本戳不符（換版型、欄數變了）→ 整份丟棄重建，反正那時本來就要重新量測。
   * 每筆只有兩個數字，1000 張卡約 54KB；分開存檔是刻意的 ——
   * dims.json 已經 400KB，混在一起會讓每次落地都在 iCloud 上同步更大的檔案。
   *
   * ⚠️ 只記錄「已定案」的卡片高度（圖片載完＋預覽文字填好，見 cardSettled），
   *    否則會把骨架高度寫成永久值，第二次開啟直接繼承錯誤。 */
  cardHeightsPath() { return this.ogCacheDir() + '/card-heights.json'; }

  async loadCardHeights() {
    this._cardH = {};
    this._cardHMeta = null;
    try {
      const a = this.app.vault.adapter;
      const p = this.cardHeightsPath();
      if (!(await a.exists(p))) return;
      const raw = JSON.parse(await a.read(p));
      if (raw && raw.h && typeof raw.h === 'object') {
        this._cardH = raw.h;
        this._cardHMeta = { colW: raw.colW, layout: raw.layout };
      }
    } catch (e) { this._cardH = {}; this._cardHMeta = null; }
  }

  /* 目前的欄寬／版型是否與存檔時相同。
     欄寬給 1px 容差：視窗寬度些微變動會讓 colW 算出零點幾像素的差，
     那不該讓整份索引失效。 */
  cardHeightsUsable(colW, layout) {
    const m = this._cardHMeta;
    if (!m || !m.layout) return false;
    if (m.layout !== layout) return false;
    return Math.abs((m.colW || 0) - colW) < 1;
  }

  /* 記錄一張卡的實測高度。欄寬或版型與現存版本戳不同 → 整份重來。 */
  recordCardHeight(path, h, colW, layout) {
    if (!path || !(h > 0)) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    const mtime = file && file.stat ? file.stat.mtime : 0;
    if (!this.cardHeightsUsable(colW, layout)) {
      this._cardH = {};
      this._cardHMeta = { colW, layout };
    }
    const rec = this._cardH[path];
    const nh = Math.round(h);
    if (rec && rec[0] === nh && rec[1] === mtime) return;   // 沒變就不寫
    this._cardH[path] = [nh, mtime];
    this.saveCardHeights();
  }

  /* 查出可直接採信的高度；沒有或已過期回 0。
     mtime 不符代表筆記被編輯過（標題／內文可能變了）→ 不採信。 */
  cardHeightFor(path, colW, layout) {
    if (!this.cardHeightsUsable(colW, layout)) return 0;
    const rec = this._cardH && this._cardH[path];
    if (!rec) return 0;
    const file = this.app.vault.getAbstractFileByPath(path);
    const mtime = file && file.stat ? file.stat.mtime : 0;
    if (rec[1] !== mtime) return 0;
    return rec[0] > 0 ? rec[0] : 0;
  }

  // 寫檔節流：比照 dims 的「累積門檻 + 固定窗 + 閒置才寫」
  saveCardHeights() {
    this._cardHDirty = (this._cardHDirty || 0) + 1;
    if (this._cardHSaveT) return;
    const wait = this._cardHDirty >= 50 ? 1500 : 4000;
    this._cardHSaveT = setTimeout(() => {
      this._cardHSaveT = 0;
      const run = () => { this._writeCardHeights().catch(() => {}); };
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 2000 });
      else run();
    }, wait);
  }

  async flushCardHeights() {
    if (this._cardHSaveT) { clearTimeout(this._cardHSaveT); this._cardHSaveT = 0; }
    if (this._cardHDirty) await this._writeCardHeights();
  }

  async _writeCardHeights() {
    this._cardHDirty = 0;
    try {
      const a = this.app.vault.adapter;
      const dir = this.ogCacheDir();
      if (!(await a.exists(dir))) await a.mkdir(dir);
      const m = this._cardHMeta || {};
      await a.write(this.cardHeightsPath(), JSON.stringify({ v: 1, colW: m.colW, layout: m.layout, h: this._cardH || {} }));
    } catch (e) {}
  }

  async _writeDimIndex() {
    this._dimDirty = 0;
    try {
      const a = this.app.vault.adapter;
      const dir = this.ogCacheDir();
      if (!(await a.exists(dir))) await a.mkdir(dir);
      await a.write(this.dimIndexPath(), JSON.stringify(this._dimIndex));
    } catch (e) {}
  }

  /* 取得 pdf.js（PDF 首頁縮圖用）。
     ⚠️ 不可以直接查 window.pdfjsLib：那是 Obsidian **開過 PDF 檔之後**才注入的全域變數。
        本次工作階段還沒開過任何 PDF 的使用者，查到的永遠是 undefined
        → 整批 PDF 卡永遠不會有封面（而且完全沒有錯誤訊息，很難察覺）。
        官方的 loadPdfJs() 會確保模組載入好再回傳，這才是正解。
     結果快取成一個 promise：同時有多張 PDF 卡進視野時只會載入一次。 */
  ensurePdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (!this._pdfjsP) {
      this._pdfjsP = Promise.resolve()
        .then(() => (typeof loadPdfJs === 'function' ? loadPdfJs() : null))
        .then((m) => m || window.pdfjsLib || null)
        .catch(() => null);
    }
    return this._pdfjsP;
  }

  // 連結預覽快取：資料夾與索引檔（放外掛資料夾，不污染 vault 筆記）
  ogCacheDir() { return this.manifest.dir + '/og-cache'; }
  async loadOgIndex() {
    /* _ogIndexOk：索引「確實反映磁碟現況」才為 true。
       ⚠️ 這個旗標是 pruneOgCache 的安全鎖：讀檔或 JSON.parse 失敗時（檔案被截斷、
          iCloud 衝突副本、新舊 session 交錯寫入），索引會是空的**但不是真的沒有圖**，
          此時若照樣清掃就會把整個 og-cache 刪光。 */
    this._ogIndexOk = false;
    try {
      const a = this.app.vault.adapter;
      const p = this.ogCacheDir() + '/index.json';
      if (await a.exists(p)) this._ogIndex = JSON.parse(await a.read(p)) || {};
      this._ogIndexOk = true;   // 乾淨解析，或檔案確實還不存在（全新安裝）
    } catch (e) { this._ogIndex = {}; }
  }
  saveOgIndex() {
    this._ogDirty = 1;
    clearTimeout(this._ogSaveT);
    this._ogSaveT = setTimeout(() => { this._writeOgIndex(); }, 800);
  }

  /* ⚠️ _ogIndexOk 為 false（啟動時讀索引失敗）時**禁止**把索引寫回磁碟（2026-11-24）。
     以前的連鎖：讀檔失敗 → 記憶體索引是空的 → 這次只要抓到一張圖就把「幾乎空」的索引寫回去
     → 下次啟動讀檔成功、_ogIndexOk 為 true，保險絲只擋「一張都沒有」→ 其餘圖全被當孤兒刪光。
     寫入前先再讀一次磁碟：這次讀得到（暫時性錯誤，例如 iCloud 還沒下載完）就把磁碟上的項目
     併回來（記憶體裡這次新抓的優先），恢復正常；讀不到或解析失敗就維持不寫，
     這次工作階段新抓的圖下次啟動會被當孤兒，交給 pruneOgCache 的比例保險絲把關。 */
  async _recoverOgIndex() {
    try {
      const a = this.app.vault.adapter;
      const p = this.ogCacheDir() + '/index.json';
      const disk = (await a.exists(p)) ? (JSON.parse(await a.read(p)) || {}) : {};
      if (!isPlainObject(disk)) return false;
      // 就地合併、不換物件：抓圖中的 fetchOgImage 手上握著的是同一個 idx 參照
      const mem = this._ogIndex || (this._ogIndex = {});
      for (const k of Object.keys(disk)) { if (!Object.prototype.hasOwnProperty.call(mem, k)) mem[k] = disk[k]; }
      this._ogIndexOk = true;
      return true;
    } catch (e) { return false; }
  }

  async _writeOgIndex() {
    this._ogDirty = 0;
    if (!this._ogIndexOk && !(await this._recoverOgIndex())) {
      if (!this._ogWriteBlockedWarned) {
        this._ogWriteBlockedWarned = true;
        console.warn('[Gallery Navigator] og-cache/index.json could not be read at startup; not overwriting it this session.');
      }
      return;
    }
    try {
      const a = this.app.vault.adapter;
      const dir = this.ogCacheDir();
      if (!(await a.exists(dir))) await a.mkdir(dir);
      await a.write(dir + '/index.json', JSON.stringify(this._ogIndex));
    } catch (e) {}
  }

  // 還有沒寫出去的 og 索引就立刻寫（onunload 用，比照 flushDimIndex）
  async flushOgIndex() {
    if (this._ogSaveT) { clearTimeout(this._ogSaveT); this._ogSaveT = 0; }
    if (this._ogDirty) await this._writeOgIndex();
  }

  /* ⚠️ 刪除／改名一律要做「前綴比對」，不能只比對單一路徑字串。
     Obsidian 的 vault delete/rename 對**資料夾**只發資料夾本身那一次事件，
     底下的每則筆記不會各發一次。只比對單一路徑的話，搬一個資料夾就等於：
     底下所有筆記的索引 key 全部停留在舊路徑 → 讀不到 → 用新路徑重抓一張新圖，
     而舊記錄還留在索引裡（所以舊圖檔一直被 keep 保護，prune 也清不掉）
     → 索引與圖檔雙雙只增不減，正好抵銷清掃機制的意義。
     這支判斷「path 自己，或 path 底下的任何子路徑」。 */
  _pathsUnder(obj, base, prefix) {
    if (!obj) return [];
    const self = prefix + base;
    const under = prefix + base + '/';
    return Object.keys(obj).filter((k) => k === self || k.startsWith(under));
  }

  /** 檔案／資料夾被刪 → 連同 og 圖檔、og 索引、長寬比索引一起回收（vault delete 事件） */
  async forgetCachedFor(path) {
    if (!path) return;
    const a = this.app.vault.adapter;
    const og = this._ogIndex;
    const ogKeys = this._pathsUnder(og, path, '');
    if (ogKeys.length) {
      const files = [];
      for (const k of ogKeys) {
        if (og[k] && og[k].file) files.push(og[k].file);
        delete og[k];
      }
      this.saveOgIndex();
      /* 2026-11-24：刪圖檔前確認沒有其他索引項目還指向同一檔名。
         舊版檔名只由筆記路徑決定，改名後的筆記與後來同路徑的新筆記可能共用一個檔名，
         刪掉其中一篇就會把另一篇的預覽圖一起刪掉。 */
      const stillUsed = new Set();
      for (const rec of Object.values(og)) { if (rec && rec.file) stillUsed.add(rec.file); }
      for (const fname of files) {
        if (stillUsed.has(fname)) continue;
        try {
          const p = this.ogCacheDir() + '/' + fname;
          if (await a.exists(p)) await a.remove(p);
        } catch (e) {}
      }
    }
    /* 長寬比索引有三種 key，全部都要清：
         '<路徑>'      vault 圖片本身
         'og:<路徑>'   該筆記的 og:image
         'pdf:<路徑>'  該 PDF 的第一頁縮圖  */
    const dim = this._dimIndex;
    if (dim) {
      const keys = DIM_KEY_PREFIXES.flatMap((pre) => this._pathsUnder(dim, path, pre));
      for (const k of keys) delete dim[k];
      if (keys.length) this.saveDimIndex();
    }
    // 卡片高度索引（key 就是筆記路徑，同樣要含子路徑）
    const ch = this._cardH;
    if (ch) {
      const keys = this._pathsUnder(ch, path, '');
      for (const k of keys) delete ch[k];
      if (keys.length) this.saveCardHeights();
    }
  }

  /** 改名／搬移 → 索引的 key 跟著搬（不重抓、也不留孤兒；圖檔名不動，靠索引指向） */
  renameCachedFor(newPath, oldPath) {
    if (!newPath || !oldPath || newPath === oldPath) return;
    // 舊 key 換頭：'A/x.md' 在 A→B 時變成 'B/x.md'（前綴長度固定，直接切）
    const swap = (obj, prefix) => {
      const keys = this._pathsUnder(obj, oldPath, prefix);
      for (const k of keys) {
        const tail = k.slice(prefix.length + oldPath.length);   // '' 或 '/子路徑'
        obj[prefix + newPath + tail] = obj[k];
        delete obj[k];
      }
      return keys.length;
    };
    if (this._ogIndex && swap(this._ogIndex, '')) this.saveOgIndex();
    const dim = this._dimIndex;
    // 三種前綴都要搬（用 reduce 而非 || ，每一種都必須執行，不能短路）
    if (dim && DIM_KEY_PREFIXES.reduce((n, pre) => n + swap(dim, pre), 0)) this.saveDimIndex();
    if (this._cardH && swap(this._cardH, '')) this.saveCardHeights();
  }

  /* og-cache 裡沒有任何索引項引用的圖檔＝孤兒，清掉。
     這支會刪檔，所以四道防線一個都不能少：
       ① 索引必須「確實載入成功」（_ogIndexOk），不能只是「載入完了」——
          解析失敗時索引是空的，照掃會把整個資料夾刪光。
       ② 有任務在飛就整輪跳過：正在下載的圖還沒寫進索引，會被誤判成孤兒。
       ③ keep 在 list() **之後**才蒐集，縮小「快照後才落地的新圖」這個競態窗。
       ④ 保險絲：索引一張圖都沒有、資料夾卻有一堆檔案 → 一定是哪裡不對，不動手。
       ⑤ 比例保險絲（2026-11-24）：要刪的檔超過現有圖檔的一半 → 也不動手，只記一筆警告。
          ④ 只擋「索引全空」，擋不住「索引只剩幾筆」（例如之前某次讀檔失敗後寫回了幾乎空的索引）。
          正常情況下孤兒很少：刪筆記時 forgetCachedFor 已經同步把圖刪了。 */
  async pruneOgCache() {
    if (!this._ogIndexOk) return 0;                                    // ①
    if (this.ogGate && (this.ogGate.busy || this.ogGate.queue.length)) return 0;   // ②
    try {
      const a = this.app.vault.adapter;
      const dir = this.ogCacheDir();
      if (!(await a.exists(dir))) return 0;
      const list = await a.list(dir);
      const files = (list.files || []).filter((f) => {
        const name = f.split('/').pop();
        /* 索引檔本身。card-heights.json 也放在這個資料夾（見 cardHeightsPath），
           以前漏列 → 每次啟動的閒置清掃都把它當孤兒刪掉，卡片高度索引等於從來沒存住。
           用「.json 一律不刪」而不是再補一個檔名：之後再放新的索引檔進來也不會重演。 */
        return !name.endsWith('.json');
      });
      const keep = new Set();                                          // ③
      for (const rec of Object.values(this._ogIndex || {})) {
        if (rec && rec.file) keep.add(rec.file);
      }
      if (!keep.size && files.length > 2) return 0;                    // ④
      const doomed = files.filter((f) => !keep.has(f.split('/').pop()));
      if (doomed.length > 2 && doomed.length > files.length / 2) {    // ⑤
        console.warn('[Gallery Navigator] og-cache prune skipped: ' + doomed.length + ' of ' + files.length
          + ' images are not in the index, which looks like a damaged index rather than real orphans.');
        return 0;
      }
      let removed = 0;
      for (const f of doomed) {
        try { await a.remove(f); removed++; } catch (e) {}
      }
      return removed;
    } catch (e) { return 0; }
  }

  /* 把還在去抖窗裡的狀態與四個索引立刻寫出（onunload 與 workspace 'quit' 共用）。
     狀態最先送：它最小也最重要，以前排在四個索引後面，前面任何一個慢了就輪不到它。
     Obsidian 不會等 async 的 onunload 跑完，所以順序就是優先權。

     ⚠️ 多次呼叫一律**排隊**，不並行：關閉 App 時可能先走 'quit' 再走 onunload，
        兩輪若同時對同一個索引檔 adapter.write，桌機底層是 fs.writeFile，
        同檔並行寫入不保證完整，最壞會留下半截 JSON。
        排隊後第二輪看到的 dirty 旗標已被第一輪清掉 → 索引不會重寫；
        狀態那份再寫一次也只是同樣的內容（_persistNow 沒變動就不碰 data.json）。 */
  flushPending() {
    const run = async () => {
      clearTimeout(this._saveT);
      this._saveT = null;
      const stateSaved = this.persistState();
      await this.flushDimIndex();                     // 長寬比索引改成閒置才寫 → 這裡要補刷
      await this.flushCardHeights();                  // 卡片高度索引同理
      /* og 圖與縮圖：圖片檔已落地、索引卻還卡在去抖窗（800ms／1500ms）裡就被停用／更新的話，
         下次啟動索引對不上 → 重抓重做、舊檔成孤兒。兩者都要補刷。 */
      await this.flushOgIndex();
      if (this.thumbs) { try { await this.thumbs.flush(); } catch (e) {} }
      await stateSaved;
    };
    // 沒有上一輪在跑 → 同步開跑（狀態的寫入在這次呼叫內就送出）；有 → 接在它後面
    const prev = this._flushQ;
    const q = (prev ? prev.then(run) : run()).catch(() => {});
    this._flushQ = q;
    q.then(() => { if (this._flushQ === q) this._flushQ = null; });
    return q;
  }

  async onunload() {
    // 停用外掛 → 立刻還原抽屜外觀（我們改的是宿主的元素，不能留下痕跡）
    document.body.removeClass('gn-drawer-skin');
    // 卸載前把尚未寫入的狀態刷出去（順序見 flushPending）
    const flushed = this.flushPending();
    if (this.search) this.search.disposeTimers();   // modify 去抖的待觸發計時器
    await flushed;
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeftLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  // 這個路徑是否落在「隱藏資料夾」裡（含子孫資料夾）——搜尋結果要跳過這些
  isHiddenPath(path) {
    const hidden = this.state.hiddenFolders || [];
    return hidden.some((h) => path === h || path.startsWith(h + '/'));
  }

  // 點筆記內 #標籤 → 開畫廊標籤模式（2026-07-19）
  async openGalleryTag(tag) {
    await this.activateView();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const v = leaf && leaf.view;
    if (!(v instanceof GalleryView)) return;
    this.state.leftMode = 'tag';
    this.state.activeTag = tag;
    // 巢狀標籤：展開所有祖先，左樹才看得到選中的節點
    const expanded = new Set(this.state.expandedTags || []);
    const parts = tag.split('/');
    let acc = '';
    for (const p of parts.slice(0, -1)) { acc = acc ? acc + '/' + p : p; expanded.add(acc); }
    this.state.expandedTags = [...expanded];
    this.saveState();
    v._searchOn = false; v._searchQ = '';
    v.render();
    v.gotoCardsMobile();
  }

  // 懸浮搜尋的 Shift+Enter：開畫廊並直接進入搜尋模式顯示全部結果
  async openGallerySearch(q) {
    await this.activateView();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const v = leaf && leaf.view;
    if (v instanceof GalleryView) {
      v._searchOn = true;
      v._searchQ = q;
      v.render();
    }
  }
};

module.exports = { GalleryPlugin, GallerySettingTab, VIEW_TYPE };

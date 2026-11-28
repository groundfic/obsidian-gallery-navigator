'use strict';

/* ===== 全文搜尋（2026-11-24 從 gallery.js 拆出）=====
   為什麼拆：gallery.js 單檔八千多行，搜尋這一塊（斷詞、摘要、高亮、懸浮搜尋視窗、
   BM25 索引）幾乎自成一體，對外只用到少數幾個輔助函式，是最好先拆出來的一塊。
   這次是**純搬移**：下方「搬移區塊」與原本 gallery.js 裡的程式碼逐字相同，
   沒有改名、改邏輯或重新排版；只多了這段檔頭、依賴注入與最後的匯出。

   依賴從哪來：
     • obsidian 的 SuggestModal、TFile、i18n 的 t → 直接 require（與 gallery.js 拿到的是同一份模組，
       語言切換 setLang() 一樣會生效）。
     • coverSrc、tagsOf、IMG_EXT → 由 gallery.js 在模組載入時呼叫 init() 注入。
       不直接 require('./gallery.js')：gallery.js 本身要 require 這支，反過來 require 會形成
       循環依賴，載入順序一錯就拿到半成品的 exports（undefined）。
       也不把這幾個搬過來：卡片牆、封面解析大量使用它們，屬於 gallery.js 的核心邏輯。
   ⚠️ 搬移區塊裡若要用到 gallery.js 的新東西，請加進 init() 的注入清單，
      不要在這裡 require gallery.js，也不要複製一份 gallery.js 的模組層級快取。 */

const { SuggestModal, TFile } = require('obsidian');
const { t } = require('./i18n.js');

// 由 gallery.js 注入（見 init）。在 init() 之前這三個都是 undefined。
let coverSrc, tagsOf, IMG_EXT;
function init(deps) {
  ({ coverSrc, tagsOf, IMG_EXT } = deps);
}

/* ─────────────── 以下為搬移區塊（與原 gallery.js 逐字相同） ─────────────── */

/* ==================== 搜尋索引（ICU 斷詞 + bigram 兜底 + BM25）====================
   為什麼要混合兩種斷詞：
   - Intl.Segmenter（瀏覽器內建 ICU）：詞義正確、排名準，但會切錯。
       實測「極簡直觀」→ [極][簡直][觀]，導致搜「極簡」「直觀」全都漏掉。
   - bigram（雙字元）：把「設計思考」拆成 設計/計思/思考，絕不漏搜，但雜訊多、排名差。
   → 兩者同時索引：ICU 負責「排名準」，bigram 負責「不漏搜」。
   （Omnisearch 要另外裝 Chinese Segmenter 才能搜中文，這裡不用。）
   ============================================================================ */

const GN_CJK_RUN = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]+/g;
const _gnSeg = (typeof Intl !== 'undefined' && Intl.Segmenter)
  ? new Intl.Segmenter('zh-TW', { granularity: 'word' })
  : null;

function gnTokenize(text) {
  const out = [];
  if (!text) return out;
  const s = String(text).toLowerCase();
  if (_gnSeg) {
    for (const x of _gnSeg.segment(s)) if (x.isWordLike) out.push(x.segment);
  } else {
    for (const m of s.match(/[a-z0-9_]+/g) || []) out.push(m); // 沒有 Segmenter 時的退路
  }
  // CJK bigram 兜底
  const runs = s.match(GN_CJK_RUN);
  if (runs) {
    for (const run of runs) {
      if (run.length === 1) { out.push(run); continue; }
      for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
    }
  }
  return out;
}

// 去掉 frontmatter / 程式碼區塊 / 網址，減少索引雜訊
function gnCleanBody(raw) {
  let s = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/!?\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g, ' $1 ');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  return s;
}

// 查詢用斷詞：若已有 2 字以上的 token，就丟掉單字 CJK
// （ICU 會把「極簡」也切出單字 極/簡，導致任何含「極」或「簡」的筆記都被撈進來、稀釋排名）
function gnTokenizeQuery(q) {
  const all = gnTokenize(q);
  const multi = all.filter((t) => t.length >= 2);
  return multi.length ? multi : all;
}

/* ===== 命中高亮 ===== */

// 要高亮的詞：完整查詢字串 + ICU 切出的詞（≥2 字）。
// 刻意「不」用 bigram —— bigram 會產生「計思」這種怪片段，高亮起來很醜。
function gnHighlightTerms(q) {
  const s = String(q || '').trim();
  if (!s) return [];
  const set = new Set([s.toLowerCase()]);
  if (_gnSeg) {
    for (const x of _gnSeg.segment(s.toLowerCase())) {
      if (x.isWordLike && x.segment.length >= 2) set.add(x.segment);
    }
  } else {
    for (const m of s.toLowerCase().match(/[a-z0-9_]+/g) || []) set.add(m);
  }
  return [...set].sort((a, b) => b.length - a.length);   // 長的先配，避免被短的切斷
}

// 把 text 寫進 el，命中的詞包成 <span class="gn-hit">
// 用 DOM API 而非 innerHTML：筆記內容是使用者資料，絕不能直接塞 HTML
function gnHighlightInto(el, text, terms) {
  el.empty();
  if (!terms || !terms.length) { el.setText(text); return; }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let re;
  try { re = new RegExp('(' + terms.map(esc).join('|') + ')', 'gi'); }
  catch (e) { el.setText(text); return; }

  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) { re.lastIndex++; continue; }   // 防呆：零長度匹配會無限迴圈
    if (m.index > last) el.appendText(text.slice(last, m.index));
    el.createSpan({ cls: 'gn-hit', text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) el.appendText(text.slice(last));
}

// 取「命中處的上下文片段」，而不是筆記開頭前幾行。
// 搜尋時你要看的是「這個詞出現在什麼脈絡」，不是這篇筆記怎麼開頭的。
function gnSnippet(raw, terms, maxLen) {
  maxLen = maxLen || 140;
  const body = gnCleanBody(raw).replace(/\s+/g, ' ').trim();
  if (!body) return '';
  if (!terms || !terms.length) return body.slice(0, maxLen);

  const lower = body.toLowerCase();
  let pos = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (pos < 0 || i < pos)) pos = i;
  }
  if (pos < 0) return body.slice(0, maxLen);   // 只命中標題/標籤，內文沒有 → 退回開頭

  const start = Math.max(0, pos - 24);
  const end = Math.min(body.length, start + maxLen);
  return (start > 0 ? '…' : '') + body.slice(start, end) + (end < body.length ? '…' : '');
}

/* ===== 懸浮搜尋（Spotlight 風）=====
   SuggestModal + GnSearchIndex（BM25，含 PDF）。由指令「🔍 懸浮搜尋」開啟，
   可在 設定→快捷鍵 綁快捷鍵、手機可加到工具列。
   ↵ 開啟 / Cmd+↵ 新分頁 / Shift+↵ 把全部結果丟到畫廊卡片牆。 */
class GnSearchModal extends SuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.setPlaceholder(t('Search notes and PDFs (full-text)…'));
    this.emptyStateText = t('No matching notes');
    this.limit = 30;
    this.modalEl.addClass('gn-search-modal');
    this.setInstructions([
      { command: '↑↓', purpose: t('to navigate') },
      { command: '↵', purpose: t('to open') },
      { command: 'Cmd/Ctrl+↵', purpose: t('to open in a new tab') },
      { command: 'Shift+↵', purpose: t('show all results in gallery') },
    ]);
    this.scope.register(['Shift'], 'Enter', () => { this.toGallery(); return false; });
  }

  /* 去抖 150ms：SuggestModal 每個 keystroke 都會叫這支，而 search() 要跑 BM25
     掃過所有命中文件。打字中途的每一個中間字串都算一次純屬浪費（畫廊內的搜尋列
     早就有去抖，這裡比照）。做法：等 150ms，期間又有新輸入就直接放棄這一輪。 */
  async getSuggestions(q) {
    q = (q || '').trim();
    this._q = q;
    if (!q) return [];
    const seq = (this._seq = (this._seq || 0) + 1);
    await new Promise((r) => setTimeout(r, 150));
    if (seq !== this._seq) return [];           // 已經有更新的輸入 → 這輪作廢
    const idx = this.plugin.search;
    if (!idx.ready) await idx.ensureReady();   // 惰性建索引（首次 ~1 秒，之後增量）
    if (seq !== this._seq) return [];
    // 多撈一些再過濾隱藏資料夾，湊滿 30 筆
    return idx.search(q, 90).filter((h) => !this.plugin.isHiddenPath(h.path)).slice(0, 30);
  }

  renderSuggestion(hit, el) {
    el.addClass('gn-search-sug');
    const terms = gnHighlightTerms(this._q);
    const f = this.app.vault.getAbstractFileByPath(hit.path);

    // 左：文字堆疊（標題 / 路徑 / 內文片段）
    const txt = el.createDiv('gn-search-sug-txt');
    const t = txt.createDiv('gn-search-sug-title');
    gnHighlightInto(t, hit.title, terms);
    if (/\.pdf$/i.test(hit.path)) t.createSpan({ cls: 'gn-search-sug-ext', text: 'PDF' });
    txt.createDiv({ cls: 'gn-search-sug-path', text: hit.path });
    // 內文片段：先渲染標題不卡清單，讀到內文再補上（md 才有）
    if (f instanceof TFile && f.extension === 'md') {
      const sn = txt.createDiv('gn-search-sug-snippet');
      this.app.vault.cachedRead(f).then((raw) => {
        const s = gnSnippet(raw, terms, 90);
        if (s) gnHighlightInto(sn, s, terms); else sn.remove();
      }).catch(() => sn.remove());
    }

    // 右：縮圖（沿用卡片牆的封面邏輯：圖片檔本身 / md 的 cover 或第一張內嵌圖）
    if (f instanceof TFile) {
      const src = IMG_EXT.test(f.path)
        ? this.app.vault.getResourcePath(f)
        : (f.extension === 'md' ? coverSrc(this.app, this.app.metadataCache.getFileCache(f), f.path) : null);
      if (src) {
        const im = el.createEl('img', { cls: 'gn-search-sug-thumb' });
        im.src = src;
        im.loading = 'lazy';
        im.decoding = 'async';
        im.onerror = () => im.remove();   // 外部圖抓不到就安靜拿掉，不留破圖
      }
    }
  }

  onChooseSuggestion(hit, evt) {
    this.app.workspace.openLinkText(hit.path, '', !!(evt && (evt.metaKey || evt.ctrlKey)));
  }

  // Shift+Enter：關閉面板，改在畫廊卡片牆顯示全部結果
  toGallery() {
    const q = (this.inputEl.value || '').trim();
    this.close();
    if (q) this.plugin.openGallerySearch(q);
  }
}

class GnSearchIndex {
  constructor(app) {
    this.app = app;
    this.docs = [];        // id → { path, title, len, mtime }；null = 墓碑（已刪除/已過期）
    this.byPath = new Map(); // path → id（增量更新時要找回舊 id）
    // token → 扁平陣列 [id, tf, id, tf, …]
    // 用扁平陣列而非 Map-of-Map：postings 約 29 萬筆，Map-of-Map 會吃掉上百 MB，手機扛不住
    this.inv = new Map();
    this.totalLen = 0;
    this.live = 0;         // 有效（非墓碑）文件數
    this.avgLen = 1;
    this.ready = false;
    this._buildPromise = null;
    this.deadLen = 0;        // 墓碑累積的 token 量（估計值，用來決定何時整理 inv）
    this._modT = new Map();  // path → 去抖計時器（modify 事件）
    /* 建索引期間（ready 為 false、build 正在跑）收到的 vault 事件先排隊，建完再補做（2026-11-24）。
       以前直接丟掉：build 開頭就拍下檔案清單，之後新增、刪除、改名的檔案要等下次重建才對得上 ——
       剛建好的筆記搜不到、已刪除的筆記還搜得到。 */
    this._building = false;
    this._pendingEv = [];    // { file, oldPath? }
    /* 前綴查詢用的排序 token 表（見 _tokenKeys）。
       inv 有約 29 萬個 key，前綴展開原本每次查詢都對整份做 startsWith，
       是搜尋 modal 打字卡頓的主因。 */
    this._keys = null;       // 排序後的 token 陣列
    this._keysNew = [];      // 新增但尚未併入的 token（線性合併，不重排）
    this._keysDirty = true;  // true = 下次查詢整份重建
  }

  /* 排序 token 表：
       • 整份重建只發生在 build() / compact() 之後（罕見）
       • 平時新增的 token 累積在 _keysNew，查詢時做一次 O(n+k) 線性合併
       • 累積太多（>2000）就乾脆整份重排，避免合併成本超過重排 */
  _tokenKeys() {
    if (this._keysDirty || !this._keys) {
      this._keys = [...this.inv.keys()].sort();
      this._keysNew = [];
      this._keysDirty = false;
      return this._keys;
    }
    if (this._keysNew.length) {
      if (this._keysNew.length > 2000) { this._keysDirty = true; return this._tokenKeys(); }
      const add = [...new Set(this._keysNew)].sort();
      this._keysNew = [];
      const a = this._keys, out = new Array(a.length + add.length);
      let i = 0, j = 0, k = 0;
      while (i < a.length && j < add.length) out[k++] = a[i] <= add[j] ? a[i++] : add[j++];
      while (i < a.length) out[k++] = a[i++];
      while (j < add.length) out[k++] = add[j++];
      out.length = k;
      this._keys = out;
    }
    return this._keys;
  }

  /* 前綴查詢：二分找下界，再往後掃到不符為止 → O(log n + k)。
     ⚠️ sort() 的 UTF-16 碼位順序與 startsWith 一致，同前綴的 key 必為連續區段。 */
  prefixTokens(prefix, max) {
    const keys = this._tokenKeys();
    let lo = 0, hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] < prefix) lo = mid + 1; else hi = mid;
    }
    const out = [];
    for (let i = lo; i < keys.length && out.length < max; i++) {
      if (!keys[i].startsWith(prefix)) break;
      out.push(keys[i]);
    }
    return out;
  }

  /* ── PDF 內文：借用 text-extractor 外掛的 API（它自帶持久快取，Omnisearch 也是用這支） ── */
  teApi() {
    const p = this.app.plugins && this.app.plugins.plugins
      ? this.app.plugins.plugins['text-extractor'] : null;
    return p && p.api ? p.api : null;
  }

  // onlyCached=true：只拿「已經擷取過」的文字（不觸發解析/OCR）→ 建索引時不會卡住。
  // onlyCached=false：真的去擷取（可能很慢）→ 給「擷取全部 PDF 內文」指令用。
  async pdfText(f, onlyCached) {
    const api = this.teApi();
    if (!api || typeof api.extractText !== 'function') return '';
    try {
      if (onlyCached && typeof api.isInCache === 'function') {
        const cached = await api.isInCache(f);
        if (!cached) return '';
      }
      return (await api.extractText(f)) || '';
    } catch (e) { return ''; }
  }

  // 把單一檔案寫進索引（build 與增量更新共用）
  // md → 檔名/標題/標籤/內文；pdf → 檔名 + （已擷取的）內文
  /* 2026-11-24：舊資料的墓碑（_tombstone）移到這裡、**讀檔完成之後、寫入之前同步執行**。
     以前呼叫端先 _tombstone 再 await _indexFile，中間隔著非同步讀檔：
     同一個檔被兩條路徑同時重建（modify 去抖＋PDF 暖機、create＋rename……）時，
     兩邊都先墓碑（第二次是空操作）、再各寫一份 → 索引裡留下兩份 → 搜尋結果重複。
     現在「墓碑舊的＋寫入新的」之間沒有 await，後完成的那份一定會把先寫入的那份標成墓碑。
     讀檔期間檔案被刪掉／換成別的檔 → 不寫入（否則已刪除的筆記會復活在搜尋結果裡）。 */
  async _indexFile(f, opts) {
    const o = opts || {};
    let fields;

    if (f.extension === 'pdf') {
      const text = await this.pdfText(f, o.forcePdf ? false : true);
      if (this.app.vault.getAbstractFileByPath(f.path) !== f) return;
      fields = [
        [f.basename, 8],
        [text, 1],
      ];
    } else {
      let raw = '';
      try { raw = await this.app.vault.cachedRead(f); } catch (e) { return; }
      if (this.app.vault.getAbstractFileByPath(f.path) !== f) return;
      const cache = this.app.metadataCache.getFileCache(f) || {};
      // 欄位加權：檔名 8 > 標題/標籤 3 > 內文 1
      fields = [
        [f.basename, 8],
        [(cache.headings || []).map((h) => h.heading).join(' '), 3],
        [tagsOf(cache).join(' '), 3],
        [gnCleanBody(raw), 1],
      ];
    }

    // 從這裡到函式結束都是同步的（見上方說明）
    this._tombstone(f.path);
    const tf = new Map();
    let len = 0;
    for (const [text, w] of fields) {
      for (const tok of gnTokenize(text)) {
        tf.set(tok, (tf.get(tok) || 0) + w);
        len += w;
      }
    }

    const id = this.docs.length;
    for (const [tok, n] of tf) {
      let arr = this.inv.get(tok);
      if (!arr) {
        arr = []; this.inv.set(tok, arr);
        if (this._keys) this._keysNew.push(tok);   // 併入排序表（_keys 還沒建就不用記）
      }
      arr.push(id, n);
    }
    this.docs.push({ path: f.path, title: f.basename, len: len || 1, mtime: f.stat.mtime });
    this.byPath.set(f.path, id);
    this.totalLen += len;
    this.live++;
    this.avgLen = this.totalLen / Math.max(1, this.live) || 1;
  }

  /* 把某個 path 的舊資料標成墓碑。
     這裡**不**立刻去 inv 刪 postings——那要掃全表，每次存檔都掃太貴。
     改為累計死掉的 token 量（deadLen），累積到一定比例才整理一次（見 maybeCompact）。

     ⚠️ 舊註解寫「一個 session 內編輯次數有限，殘留量可忽略」，這個假設不成立：
        Obsidian 自動存檔約每 2 秒就發一次 modify，編輯一小時就是上千次重新索引，
        每次都往 inv 各個 token 陣列 push 一份完整 postings。
        後果有兩層：(a) 記憶體單調成長、重啟才恢復；
        (b) IDF 用 df = arr.length / 2，墓碑也被算進 document frequency → 排名逐漸失真。 */
  _tombstone(path) {
    const old = this.byPath.get(path);
    if (old == null) return;
    const d = this.docs[old];
    if (d) { this.totalLen -= d.len; this.live--; this.deadLen += d.len; }
    this.docs[old] = null;
    this.byPath.delete(path);
    this.avgLen = this.totalLen / Math.max(1, this.live) || 1;
  }

  /* 死 postings 佔比過高時整理一次 inv。
     門檻取「死的比活的還多」且至少 5 萬 token——小 vault 不會沒事就掃全表，
     長時間編輯的 session 則大約每累積一輪就整理一次。 */
  maybeCompact() {
    if (this.deadLen <= Math.max(50000, this.totalLen * 0.5)) return false;
    this.compact();
    return true;
  }

  /* 掃過 inv，就地擠掉指向墓碑的 postings。
     只重寫陣列、不重新編號 docs——docs 的洞是幾個小物件，相對 postings 可忽略，
     而重新編號要動到所有 postings 的 id，風險大很多。 */
  compact() {
    const docs = this.docs;
    for (const [tok, arr] of this.inv) {
      let w = 0;
      for (let i = 0; i < arr.length; i += 2) {
        if (!docs[arr[i]]) continue;          // 墓碑 → 丟掉
        arr[w++] = arr[i]; arr[w++] = arr[i + 1];
      }
      if (w === arr.length) continue;         // 這個 token 沒有死 postings
      if (w === 0) { this.inv.delete(tok); this._keysDirty = true; }   // 整個 token 都沒人用了（Map 迭代中刪除是安全的）
      else arr.length = w;
    }
    this.deadLen = 0;
  }

  // 要進索引的檔案：全部 md + 全部 pdf
  // （pdf 的內文只吃 text-extractor「已快取」的部分，建索引時不會去解析／OCR）
  indexTargets() {
    const md = this.app.vault.getMarkdownFiles();
    const pdf = this.app.vault.getFiles().filter((f) => f.extension === 'pdf');
    return md.concat(pdf);
  }

  async build(onProgress) {
    const t0 = Date.now();
    // 先開始排隊、再拍檔案清單：拍完之後才發生的事件一筆都不會漏
    this._building = true;
    this._pendingEv = [];
    const files = this.indexTargets();
    this.docs = []; this.byPath = new Map(); this.inv = new Map();
    this.totalLen = 0; this.live = 0;
    this._keys = null; this._keysNew = []; this._keysDirty = true;   // 排序 token 表跟著重來

    for (let i = 0; i < files.length; i++) {
      await this._indexFile(files[i]);
      // 每 100 檔讓出 event loop，手機才不會整個卡住
      if (i % 100 === 99) {
        if (onProgress) onProgress(i + 1, files.length);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    /* 補做建索引期間排隊的事件。補做時又來的事件會再排進來，所以用迴圈直到清空；
       清空的那一刻與 ready = true 之間沒有 await，不會有事件漏在縫裡。 */
    while (this._pendingEv.length) {
      const evs = this._pendingEv;
      this._pendingEv = [];
      await this._replayPending(evs);
    }
    this._building = false;
    this.ready = true;
    // 背景把「還沒擷取過」的 PDF 慢慢抽完（不 await：不擋搜尋、不擋 UI）
    this.warmPdfCache();
    return { files: this.live, tokens: this.inv.size, ms: Date.now() - t0 };
  }

  /* 補做排隊的事件：一律依「現在的 vault 狀態」處理，而不是重播事件本身——
     同一個檔排了好幾筆只做一次，順序也不影響結果（2026-11-24）。 */
  async _replayPending(evs) {
    const gone = new Set();     // 可能已經不存在的路徑（刪除的檔、改名前的舊路徑）
    const files = new Map();    // path → TFile（新增／修改／改名後）
    for (const ev of evs) {
      if (ev.oldPath) gone.add(ev.oldPath);
      if (ev.file) files.set(ev.file.path, ev.file);
    }
    for (const p of gone) {
      if (!this.app.vault.getAbstractFileByPath(p)) this._tombstone(p);
    }
    for (const [p, f] of files) {
      const cur = this.app.vault.getAbstractFileByPath(p);
      if (!cur) { this._tombstone(p); continue; }        // 已刪除
      if (cur === f && this.indexable(f)) await this._indexFile(f);
    }
    this.maybeCompact();
  }

  // 建索引期間收到的事件先記下來（見 constructor 的 _pendingEv）。沒在建＝之後的 build 會整份掃，不必記。
  _queueEv(ev) {
    if (this._building) this._pendingEv.push(ev);
  }

  // 惰性建索引：第一次搜尋才建，並且併發呼叫只會建一次
  ensureReady(onProgress) {
    if (this.ready) return Promise.resolve(null);
    if (!this._buildPromise) {
      this._buildPromise = this.build(onProgress).finally(() => { this._buildPromise = null; this._building = false; });
    }
    return this._buildPromise;
  }

  // 這個副檔名要進索引嗎
  indexable(file) {
    return file instanceof TFile && (file.extension === 'md' || file.extension === 'pdf');
  }

  /* ===== 增量更新：只重建「那一篇」，幾 ms ===== */
  async onFileChanged(file) {
    if (!this.indexable(file)) return;
    if (!this.ready) { this._queueEv({ file }); return; }
    await this._indexFile(file);          // 舊資料的墓碑在 _indexFile 內處理
    this.maybeCompact();
    // 新加進來的 PDF → 背景把內文抽出來（抽完會自己再索引一次）
    if (file.extension === 'pdf') this.warmPdfCache();
  }

  /* modify 專用入口：per-path 去抖。
     ⚠️ 不能直接接 onFileChanged——自動存檔約每 2 秒一次，而 _indexFile 會
        cachedRead 整篇再重新斷詞（含 CJK bigram）。編輯一篇長文時等於每 2 秒
        重新 tokenize 整篇，還每次都在 inv 留下一份死 postings。
        create / rename 不走這裡（那些是單次事件，要即時生效）。 */
  onFileModified(file) {
    if (!this.indexable(file)) return;
    if (!this.ready) { this._queueEv({ file }); return; }
    const p = file.path;
    clearTimeout(this._modT.get(p));
    this._modT.set(p, setTimeout(() => {
      this._modT.delete(p);
      this.onFileChanged(file);
    }, 1200));
  }

  // 外掛卸載時把待觸發的去抖計時器收乾淨
  disposeTimers() {
    for (const tm of this._modT.values()) clearTimeout(tm);
    this._modT.clear();
  }
  onFileDeleted(file) {
    if (!this.ready) { if (file) this._queueEv({ file }); return; }
    this._tombstone(file.path);
  }
  async onFileRenamed(file, oldPath) {
    if (!this.ready) { this._queueEv({ file, oldPath }); return; }
    this._tombstone(oldPath);
    if (this.indexable(file)) await this._indexFile(file);
  }

  /* ── 背景暖機：把「還沒擷取過」的 PDF 慢慢抽完，使用者不用做任何事 ──
     • 只跑「沒在快取裡」的 PDF（絕大多數早就被 Omnisearch 抽過了 → 通常一個都不用跑）
     • 一次一個、每個之間讓出 event loop 並停 300ms → 不卡 UI
     • 手機不跑：text-extractor 的快取放在 vault 內（.obsidian/plugins/text-extractor/cache），
       會經 iCloud 同步過去，手機直接吃現成的，不必自己耗電做 OCR
     • 抽完就地更新索引 → 下一次搜尋馬上搜得到 */
  warmPdfCache() {
    if (this._warming) return;
    if (document.body.classList.contains('is-mobile')) return;
    const api = this.teApi();
    if (!api || typeof api.isInCache !== 'function') return;
    this._warming = true;

    (async () => {
      try {
        const pdfs = this.app.vault.getFiles().filter((f) => f.extension === 'pdf');
        for (const f of pdfs) {
          let cached = true;
          try { cached = await api.isInCache(f); } catch (e) { cached = true; }
          if (cached) continue;                       // 已經有文字 → 跳過（零成本）
          await this.pdfText(f, false);               // 真的擷取（只有新 PDF 會走到這）
          if (this.ready) await this._indexFile(f);   // 墓碑在 _indexFile 內
          await new Promise((r) => setTimeout(r, 300));   // 節流，別跟使用者搶 CPU
        }
      } catch (e) { /* 靜默：暖機失敗不影響搜尋，下次再試 */ }
      this._warming = false;
    })();
  }

  // 「擷取全部 PDF 內文」：真的去跑 text-extractor（可能很慢／會 OCR），
  // 擷取完就把該檔重新索引。回報進度給呼叫端。
  async extractAllPdfs(onProgress) {
    if (!this.teApi()) return { ok: false, reason: t('Text Extractor plugin is not enabled') };
    const pdfs = this.app.vault.getFiles().filter((f) => f.extension === 'pdf');
    let done = 0, withText = 0;
    for (const f of pdfs) {
      const text = await this.pdfText(f, false);        // false = 真的擷取
      if (text && text.trim()) withText++;
      if (this.ready) {                                  // 索引已建 → 立刻更新這一筆
        await this._indexFile(f);                        // 墓碑在 _indexFile 內
      }
      done++;
      if (onProgress) onProgress(done, pdfs.length);
      await new Promise((r) => setTimeout(r, 0));        // 讓出 event loop，UI 不卡死
    }
    return { ok: true, total: pdfs.length, withText };
  }

  search(query, limit = 30) {
    if (!this.ready) return [];
    const qtoks = gnTokenizeQuery(query);
    if (!qtoks.length) return [];

    const qCount = new Map();
    for (const t of qtoks) qCount.set(t, (qCount.get(t) || 0) + 1);

    // 前綴展開：拉丁/數字 token（≥2 字）額外比對「以它開頭」的索引詞——
    // 打「032」就命中「032c」、打「mag」就命中「magazine」（中文本來就有 bigram 兜底，
    // 英數沒有 → 以前一定要整個詞打完才搜得到）。展開詞打 0.7 折權重，
    // 精確命中永遠排前面；每個前綴最多展開 24 個詞，太氾濫的前綴自然被擋住。
    const qWeight = new Map();
    for (const tk of qCount.keys()) qWeight.set(tk, 1);
    for (const tk of [...qCount.keys()]) {
      if (!/^[a-z0-9_]{2,}$/.test(tk)) continue;
      /* 以前這裡對整份 inv（約 29 萬 key）跑 startsWith，每次查詢一輪。
         改走排序表的二分下界 → O(log n + k)。多抓幾個是因為要扣掉
         「長度相同」與「查詢已含」的 key，扣完再取前 24 個。 */
      let added = 0;
      for (const key of this.prefixTokens(tk, 48)) {
        if (added >= 24) break;
        if (key.length > tk.length && !qCount.has(key)) {
          qCount.set(key, 1);
          qWeight.set(key, 0.7);
          added++;
        }
      }
    }

    const N = Math.max(1, this.live);
    const k1 = 1.2, b = 0.75;         // BM25 標準參數
    const scores = new Map();

    for (const [t, qn] of qCount) {
      const arr = this.inv.get(t);
      if (!arr) continue;
      const df = arr.length / 2;
      // 出現在 >60% 文件的詞（「的」「是」…）沒有鑑別力，跳過：既拖慢又污染排名
      if (df > N * 0.6) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const w = qWeight.get(t) || 1;
      for (let i = 0; i < arr.length; i += 2) {
        const id = arr[i], freq = arr[i + 1];
        const d = this.docs[id];
        if (!d) continue;               // 墓碑：已刪除或已被新版本取代
        const s = idf * (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * d.len / this.avgLen)) * qn * w;
        scores.set(id, (scores.get(id) || 0) + s);
      }
    }

    // 注意：上面已經對「所有」命中的文件算過分數了。
    // limit 只是最後切一刀（顯示用），不影響搜尋範圍。limit <= 0 = 全部回傳。
    const ranked = [...scores.entries()].sort((a, c) => c[1] - a[1]);
    const out = (limit && limit > 0) ? ranked.slice(0, limit) : ranked;
    return out.map(([id, score]) => Object.assign({ score }, this.docs[id]));
  }
}

/* ─────────────── 搬移區塊結束 ─────────────── */

module.exports = {
  init,
  gnTokenize, gnTokenizeQuery, gnCleanBody, gnSnippet, gnHighlightTerms, gnHighlightInto,
  GnSearchModal, GnSearchIndex,
};

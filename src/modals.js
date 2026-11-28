'use strict';

/* ===== 對話框（2026-11-29 從 gallery.js 拆出）=====
   為什麼拆：gallery.js 單檔七千多行。五個對話框（交換圖片、資料夾選擇器、確認刪除、
   文字輸入、資料夾圖示選擇器）各自獨立，只靠建構子參數與回呼跟卡片牆溝通，
   對 gallery.js 的依賴只有少數幾個輔助函式，搬出去最不會牽動其他程式。
   這次是**純搬移**：下方「搬移區塊」與原本 gallery.js 裡的程式碼逐字相同，
   沒有改名、改邏輯或重新排版；只多了這段檔頭、依賴注入與最後的匯出。
   原本在 gallery.js 裡分散成三段（交換圖片在瀑布流引擎後面；資料夾選擇器～文字輸入、
   圖示選擇器在資料夾計數與 View 之間），這裡照原本的先後順序接在一起。

   依賴從哪來：
     • obsidian 的 Modal、FuzzySuggestModal、TFolder、i18n 的 t → 直接 require
       （與 gallery.js 拿到的是同一份模組：語言切換 setLang() 一樣會生效，
       FolderSuggest 裡的 instanceof TFolder 也照樣成立）。
     • MasonryLayout → 直接 require('./masonry.js')：那支不依賴任何人，沒有循環的問題。
     • IMG_EXT、isImeKey、allIconIds、setIconCached → 由 gallery.js 在模組載入時
       呼叫 init() 注入。不直接 require('./gallery.js')：gallery.js 本身要 require 這支，
       反過來 require 會形成循環依賴，載入順序一錯就拿到半成品的 exports（undefined）。
       也不把這幾個搬過來：allIconIds 背後的 _iconIdCache／_iconIdSet 也給 gallery.js 的
       iconExists()（畫資料夾自訂圖示）用；setIconCached 背後是 _svgTpl 樣板快取，
       全外掛的圖示都靠它——模組層級的快取只能有一份。
     • iconLabel、GN_ICONPICK_CHUNK 只有圖示選擇器用到 → 跟著搬過來。
   ⚠️ 搬移區塊裡若要用到 gallery.js 的新東西，請加進 init() 的注入清單，
      不要在這裡 require gallery.js，也不要複製一份 gallery.js 的模組層級快取。 */

const { Modal, FuzzySuggestModal, TFolder } = require('obsidian');
const { t } = require('./i18n.js');
const { MasonryLayout } = require('./masonry.js');   // 交換圖片視窗的瀑布牆（2026-11-29 也拆成獨立模組）

// 由 gallery.js 注入（見 init）。在 init() 之前這四個都是 undefined。
let IMG_EXT, isImeKey, allIconIds, setIconCached;
function init(deps) {
  ({ IMG_EXT, isImeKey, allIconIds, setIconCached } = deps);
}

/* ─────────────── 以下為搬移區塊（與原 gallery.js 逐字相同） ─────────────── */

/* ===== 交換圖片：挑一張 vault 內的圖替換掉筆記裡的嵌入（2026-07-20）=====
   視窗＝「最近修改的圖片瀑布牆」＋檔名搜尋；點一張就替換。
   分批渲染（同卡片牆的理由：img/ 可能有數千張，一次畫完手機會爆記憶體）。 */
class SwapImageModal extends Modal {
  constructor(app, oldFile, onPick) {
    super(app);
    this.oldFile = oldFile;      // 目前這張圖的 vault 檔案（TFile）
    this.onPick = onPick;        // 選定新圖的回呼
    this.q = '';
    this.drawn = 0;
    // ⚠️ 一次畫太多會爆記憶體：img/ 可能有數千張高解析原圖，
    //    同時解碼 60 張（每張數 MB~十幾 MB）足以讓 Obsidian 當掉。
    //    → 一批 18 張、捲到才補；並限制候選總數（見 candidates()）。
    this.CHUNK = document.body.classList.contains('is-mobile') ? 12 : 18;
    this.MAX = 300;
  }

  onOpen() {
    this.modalEl.addClass('gn-swap-modal');
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createDiv('gn-swap-title').setText(t('Swap image'));

    // 搜尋列：即時篩檔名/路徑
    const search = contentEl.createEl('input', { type: 'search', cls: 'gn-swap-search' });
    search.placeholder = t('Filter by file name…');
    /* 去抖 150ms：每個 keystroke 重畫整面牆（含建 MasonryLayout、掛卡片）太貴。
       畫廊內的搜尋列本來就有去抖，這裡比照。 */
    search.addEventListener('input', () => {
      const v = search.value.trim().toLowerCase();
      if (v === this.q) return;
      clearTimeout(this._qT);
      this._qT = setTimeout(() => { this.q = v; this.renderWall(); }, 150);
    });
    setTimeout(() => search.focus(), 0);

    this.wallEl = contentEl.createDiv('gn-swap-wall');
    this.renderWall();

    // 捲到底補下一批
    this.wallEl.addEventListener('scroll', () => {
      if (this.wallEl.scrollTop + this.wallEl.clientHeight >= this.wallEl.scrollHeight - 600) this.drawNext();
    }, { passive: true });
  }

  /* 基底清單（全 vault 圖片、依最近修改排序、排除目前這張）只算一次。
     以前每個 keystroke 都重跑 getFiles() + 副檔名 filter + 全量 sort——
     vault 有 4000+ 張圖，打一個字就是一次全表掃描加排序。
     視窗開著的期間清單不會變，篩選只是在這份基底上做 includes。 */
  baseList() {
    if (this._base) return this._base;
    const cur = this.oldFile ? this.oldFile.path : '';
    const list = this.app.vault.getFiles()
      .filter((f) => IMG_EXT.test(f.path) && f.path !== cur);
    list.sort((a, b) => b.stat.mtime - a.stat.mtime);
    // 先存「已排序的全部」：篩選後還是要能從全體挑出最近的 MAX 張
    this._base = list;
    return list;
  }

  candidates() {
    const base = this.baseList();
    const list = this.q ? base.filter((f) => f.path.toLowerCase().includes(this.q)) : base;
    return list.slice(0, this.MAX);   // 只留最近的 N 張：沒人會捲到第 300 張，也避免記憶體壓力
  }

  renderWall() {
    this.wallEl.empty();
    this.drawn = 0;
    if (this.masonry) { try { this.masonry.destroy(); } catch (e) {} }
    const grid = this.wallEl.createDiv('gn-swap-grid');
    const isMobileUI = document.body.classList.contains('is-mobile');
    this.masonry = new MasonryLayout(grid, { gap: 10, minCol: isMobileUI ? 110 : 130 });
    this.grid = grid;
    this.list = this.candidates();
    if (!this.list.length) {
      this.wallEl.createDiv('gn-swap-empty').setText(t('No images found'));
      return;
    }
    this.drawNext();
  }

  drawNext() {
    if (!this.list || this.drawn >= this.list.length) return;
    const end = Math.min(this.drawn + this.CHUNK, this.list.length);
    for (let i = this.drawn; i < end; i++) {
      const f = this.list[i];
      const cell = this.grid.createDiv('gn-swap-cell');
      const img = cell.createEl('img');
      img.src = this.app.vault.getResourcePath(f);
      img.loading = 'lazy';
      img.decoding = 'async';
      cell.createDiv('gn-swap-name').setText(f.name);
      cell.setAttr('title', f.path);
      cell.onclick = () => { this.close(); this.onPick(f); };
      this.masonry.add(cell);
    }
    this.drawn = end;
  }

  onClose() {
    clearTimeout(this._qT);          // 關閉後別再觸發一次重畫
    this._base = null;               // 放掉基底清單（數千個 TFile 參照）
    if (this.masonry) { try { this.masonry.destroy(); } catch (e) {} }
    this.contentEl.empty();
  }
}

/* ===== 資料夾選擇器（移動目的地） ===== */

class FolderSuggest extends FuzzySuggestModal {
  constructor(app, onChoose, excludePath) {
    super(app);
    this.onChoose = onChoose;
    /* 移動資料夾時排除自己與子孫，避免移進自己。
       可傳單一路徑或路徑陣列（2026-08-18：批次移動要一次排除多個來源）。 */
    this.excludePaths = !excludePath ? []
      : (Array.isArray(excludePath) ? excludePath.filter(Boolean) : [excludePath]);
    this.setPlaceholder(t('Move to which folder…'));
  }
  getItems() {
    const root = this.app.vault.getRoot();
    const folders = [root];
    const walk = (f) => {
      for (const c of f.children) if (c instanceof TFolder) { folders.push(c); walk(c); }
    };
    walk(root);
    if (!this.excludePaths.length) return folders;
    return folders.filter((f) =>
      !this.excludePaths.some((p) => f.path === p || f.path.startsWith(p + '/')));
  }
  getItemText(f) { return f.path === '/' ? '/ (' + t('vault root') + ')' : f.path; }
  onChooseItem(f) { this.onChoose(f); }
}

/* ===== 確認刪除對話框 ===== */

class ConfirmModal extends Modal {
  // extra（可選）：{ label, items: string[], checked } → 顯示勾選框＋檔案清單，
  // onConfirm 會收到勾選狀態（既有呼叫端不接參數，不受影響）
  constructor(app, message, onConfirm, extra) {
    super(app);
    this.message = message;
    this.onConfirm = onConfirm;
    this.extra = extra || null;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('p', { text: this.message });
    let chk = null;
    if (this.extra && this.extra.items && this.extra.items.length) {
      const box = contentEl.createDiv('gn-confirm-extra');
      const lab = box.createEl('label', { cls: 'gn-confirm-extra-label' });
      chk = lab.createEl('input', { type: 'checkbox' });
      chk.checked = this.extra.checked !== false;
      lab.createSpan({ text: ' ' + this.extra.label });
      const list = box.createDiv('gn-confirm-extra-list');
      for (const p of this.extra.items) list.createDiv({ cls: 'gn-confirm-extra-item', text: p });
    }
    const btns = contentEl.createDiv('modal-button-container');   // 原生 class，主題才吃得到
    const cancel = btns.createEl('button', { text: t('Cancel') });
    cancel.onclick = () => this.close();
    const ok = btns.createEl('button', { text: t('Delete') });
    ok.addClass('mod-warning');
    ok.onclick = () => { const withExtra = !!(chk && chk.checked); this.close(); this.onConfirm(withExtra); };
  }
  onClose() { this.contentEl.empty(); }
}

/* ===== 文字輸入對話框 ===== */

class InputModal extends Modal {
  // onCancel：使用者按取消／Esc／點外面關閉時呼叫。
  // 批次流程（例如 Canvas 一次轉多張圖）需要靠它知道要中止剩下的，
  // 沒有的話關掉視窗跟「送出空字串」無法區分。
  constructor(app, title, initial, onSubmit, okLabel, onCancel) {
    super(app);
    this.titleText = title;
    this.initial = initial || '';
    this.onSubmit = onSubmit;
    this.okLabel = okLabel || t('Create');
    this.onCancel = onCancel || null;
    this._submitted = false;
  }
  onOpen() {
    const { contentEl } = this;
    /* 用 Obsidian 的標準結構（2026-08-01）：
       以前是裸 <h3> + 自訂的 .gn-modal-btns → 主題針對 .modal-title /
       .modal-button-container 寫的規則全部套不到，按鈕只吃得到通用 <button>
       樣式（在 Velocity 就變成兩顆巨大膠囊）。改用原生 class 之後，
       這個對話框在任何主題下都會跟該主題其他對話框長得一樣。 */
    this.setTitle(this.titleText);
    const input = contentEl.createEl('input', { type: 'text', cls: 'gn-input' });
    input.value = this.initial;
    const btns = contentEl.createDiv('modal-button-container');
    const cancel = btns.createEl('button', { text: t('Cancel') });
    cancel.onclick = () => this.close();
    const ok = btns.createEl('button', { text: this.okLabel });
    ok.addClass('mod-cta');
    const submit = () => { const v = input.value.trim(); if (v) { this._submitted = true; this.close(); this.onSubmit(v); } };
    ok.onclick = submit;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !isImeKey(e)) submit(); });
    setTimeout(() => { input.focus(); input.select(); }, 0);
  }
  onClose() {
    this.contentEl.empty();
    if (!this._submitted && this.onCancel) this.onCancel();
  }
}

/** 顯示／搜尋用的短名：lucide-folder-open → folder-open */
function iconLabel(id) { return id.replace(/^lucide-/, ''); }

/* 圖示選擇器：搜尋框 + 網格 + **捲到底自動補下一批**。
   lucide 有一千多個圖示，一次全部 setIcon 會建出一千多個 <svg>，開啟面板會卡一下
   → 分批畫，哨兵進視野就補下一批（與卡片牆 renderInChunks 同一套機制）。 */
const GN_ICONPICK_CHUNK = 120;

class IconPickerModal extends Modal {
  constructor(app, current, onPick, onReset) {
    super(app);
    this.current = current || '';
    this.onPick = onPick;
    this.onReset = onReset;
    this._io = null;
  }
  onOpen() {
    const { contentEl } = this;
    this.setTitle(t('Choose folder icon'));
    this.modalEl.addClass('gn-iconpick-modal');

    const search = contentEl.createEl('input', { type: 'text', cls: 'gn-input' });
    search.placeholder = t('Search icons…');

    const hint = contentEl.createDiv('gn-iconpick-hint');
    // 捲動容器包住網格：哨兵要當網格的**兄弟**而不是格子，否則它會佔掉一格版位
    const scroll = contentEl.createDiv('gn-iconpick-scroll');
    const grid = scroll.createDiv('gn-iconpick-grid');
    const sentinel = scroll.createDiv('gn-iconpick-sentinel');

    const all = allIconIds();
    let hits = all;
    let drawn = 0;

    const drawNext = () => {
      const end = Math.min(drawn + GN_ICONPICK_CHUNK, hits.length);
      for (let i = drawn; i < end; i++) {
        const id = hits[i];
        const cell = grid.createDiv('gn-iconpick-cell');
        cell.setAttr('aria-label', iconLabel(id));
        if (id === this.current) cell.addClass('gn-iconpick-on');
        setIconCached(cell, id);
        cell.onclick = () => { this.close(); this.onPick(id); };
      }
      drawn = end;
      const done = drawn >= hits.length;
      if (done && this._io) { this._io.disconnect(); this._io = null; }
      sentinel.style.display = done ? 'none' : '';
      hint.setText(
        !hits.length ? t('No icons found')
          : done ? t('{{n}} icons', { n: hits.length })
            : t('{{n}} of {{total}}', { n: drawn, total: hits.length })
      );
    };

    const reset = (q) => {
      const key = q.trim().toLowerCase();
      hits = key ? all.filter((id) => iconLabel(id).includes(key)) : all;
      grid.empty();
      drawn = 0;
      scroll.scrollTop = 0;
      /* 每次重新搜尋都重建 observer：上一輪可能已經畫完並把它 disconnect 掉，
         而 disconnect 過的 observer 再 observe 也不會恢復。 */
      if (this._io) this._io.disconnect();
      this._io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) drawNext();
      }, { root: scroll, rootMargin: '200px 0px' });
      drawNext();   // 第一批
      /* ⚠️ 搜尋結果少於一批時，drawNext 已經把 _io 收掉設成 null，
         直接 .observe 會炸 "null is not an object"（卡片牆那邊踩過同一個坑）。 */
      if (this._io) this._io.observe(sentinel);
    };
    reset('');

    search.addEventListener('input', () => reset(search.value));

    const btns = contentEl.createDiv('modal-button-container');
    const resetBtn = btns.createEl('button', { text: t('Reset to default') });
    resetBtn.onclick = () => { this.close(); this.onReset(); };
    const cancel = btns.createEl('button', { text: t('Cancel') });
    cancel.onclick = () => this.close();

    setTimeout(() => search.focus(), 0);
  }
  onClose() {
    if (this._io) { this._io.disconnect(); this._io = null; }   // 不留孤兒 observer
    this.contentEl.empty();
  }
}

/* ─────────────── 搬移區塊結束 ─────────────── */

module.exports = {
  init,
  SwapImageModal, FolderSuggest, ConfirmModal, InputModal, IconPickerModal,
};

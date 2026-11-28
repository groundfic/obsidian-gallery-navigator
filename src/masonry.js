'use strict';

/* ===== 瀑布流版面引擎 MasonryLayout（2026-11-29 從 gallery.js 拆出）=====
   為什麼拆：gallery.js 單檔七千多行，這個 class 完全自成一體——只碰傳進來的容器與卡片，
   不讀任何外掛狀態、不用 gallery.js 的任何輔助函式或快取，是最乾淨能拆的一塊。
   拆出來之後也能在 node 裡用替身物件單獨測它的排版計算（見 tests/masonry.test.js）。
   這次是**純搬移**：下方「搬移區塊」與原本 gallery.js 裡的程式碼逐字相同，
   沒有改名、改邏輯或重新排版；只多了這段檔頭與最後的匯出。

   依賴從哪來：
     • 不 require 任何模組，也沒有 init()：用到的只有瀏覽器內建的 ResizeObserver、
       requestAnimationFrame、WeakMap…，以及 Obsidian 掛在 HTMLElement 上的 empty()（clear() 用）。
     • 使用者：gallery.js（卡片牆 makeGrid）、modals.js（交換圖片視窗），各自直接 require 這支。
   ⚠️ virtual.js 的 VirtualWall 用的是同一套「放進最矮那一欄」的算法（純算術版），
      改這裡的排版規則時記得一起看那邊。 */

/* ─────────────── 以下為搬移區塊（與原 gallery.js 逐字相同） ─────────────── */

/* ===== 瀑布流版面引擎（shortest-column：每張卡都放進目前最矮的那一欄） ===== */

class MasonryLayout {
  constructor(container, opts) {
    opts = opts || {};
    this.container = container;
    this.gap = opts.gap || 10;
    this.minCol = opts.minCol || 150;
    this.fixedCols = opts.fixedCols || 0;   // >0 = 強制固定欄數（手機用）
    this.items = [];
    this._lastW = 0;
    this._raf = 0;
    container.style.position = 'relative';
    this.ro = new ResizeObserver(() => {
      if (this.container.clientWidth !== this._lastW) this.scheduleLayout();
    });
    this.ro.observe(container);
    /* 任何圖片（含之後才插入的縮圖/連結圖/PDF 圖）載入完成 → 重排。
       load 事件不會冒泡，但捕獲階段抓得到，一條就涵蓋所有後續插入的圖。
       ⚠️ 這個監聽**必須**在 destroy() 裡移除，見該處說明。 */
    this._destroyed = false;
    /* 只把「那一張卡」標記成要重量測（見 layout 的說明）。
       抓不到對應的卡就退回全量重量，行為與舊版一致。 */
    this._onLoad = (e) => this.scheduleLayout(this._itemOf(e && e.target));
    container.addEventListener('load', this._onLoad, true);
    /* 量測與寫入的快取（2026-08-05）：
         _hCache 卡片高度、_pos 上次寫入的 left/top、_elW 上次寫入的 width。
       非虛擬化路徑下，每張晚到的預覽圖以前都會讓「整面牆」重量測 + 整批重寫定位。 */
    this._hCache = new WeakMap();
    this._pos = new WeakMap();
    this._elW = new WeakMap();
    this._dirty = new Set();     // 這一輪要重量測的卡
    this._fullDirty = true;      // true = 這一輪全部重量測
    this._lastH = -1;
  }
  /* 外部通知「某個節點底下的內容變了」（內文預覽載入、og 圖插入、PDF 縮圖…）。
       • 節點不在這面牆裡 → 這面牆什麼都沒變，不用動
       • 在這面牆裡 → 只標記那張卡
       • 不知道是哪個節點（node 為 null）→ 保守起見全量重量 */
  noteChanged(node) {
    if (!node) { this.scheduleLayout(); return; }
    if (!this.container.contains(node)) return;
    this.scheduleLayout(this._itemOf(node));
  }
  // 從事件目標往上找到「container 的直接子元素」＝那張卡
  _itemOf(node) {
    let n = node;
    while (n && n.parentElement && n.parentElement !== this.container) n = n.parentElement;
    return n && n.parentElement === this.container ? n : null;
  }
  add(el) {
    el.style.position = 'absolute';
    el.style.top = '0';
    el.style.left = '0';
    this.items.push(el);
    // ⚠️ 這裡**不要**再逐張 img 掛 load：建構式已在 container 用捕獲階段接了所有
    //    後代的 load（見上方註解），逐張再掛一次等於同一張圖觸發兩次 scheduleLayout。
    //    rAF 會合併所以不致命，但 layout() 是 O(全部卡片)，白跑一次代價不小。
    this.scheduleLayout(el);   // 新卡：只有它需要量測
  }
  clear() {
    this.items = [];
    this.container.empty();
    this.container.style.height = '0px';
    this._lastW = 0;
    this._lastH = 0;
    this._dirty.clear();
    this._fullDirty = true;
  }
  // 事後才發現不該顯示的項目（例如拿不到 gif 的動態 pin）→ 移除並重排
  remove(el) {
    const i = this.items.indexOf(el);
    if (i >= 0) this.items.splice(i, 1);
    el.remove();
    this.scheduleLayout();
  }
  setMinCol(w) { this.minCol = w; this.scheduleLayout(); }
  /* el 有給 → 只有那張卡需要重量測；沒給 → 全量重量（不知道誰變了時的安全預設）。
     同一幀內只要有任何一次沒給 el，這一輪就是全量。 */
  scheduleLayout(el) {
    if (el) this._dirty.add(el); else this._fullDirty = true;
    if (this._destroyed || this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.layout(); });
  }
  layout() {
    if (this._destroyed) return;
    const W = this.container.clientWidth;
    if (!W || !this.items.length) { if (!this.items.length) this.container.style.height = '0px'; return; }
    this._lastW = W;
    const cols = this.fixedCols || Math.max(1, Math.floor((W + this.gap) / (this.minCol + this.gap)));
    const colW = (W - this.gap * (cols - 1)) / cols;
    // 只有真的變了才寫 width（同值也寫會讓整牆樣式失效 → 白白多一次 reflow）
    let wChanged = false;
    for (const el of this.items) {
      if (this._elW.get(el) === colW) continue;
      el.style.width = colW + 'px';
      this._elW.set(el, colW);
      wChanged = true;
    }
    if (wChanged && colW !== this._lastColW) this._fullDirty = true;   // 欄寬變 → 所有高度都不能用了
    this._lastColW = colW;

    /* 高度只重量 dirty 的卡。以前是 items.map(offsetHeight)：
       任何一張晚到的圖載入完成，整面牆（可能數百張）就重量一次，
       跨幀連續載入＝連續滿版 reflow。 */
    const full = this._fullDirty;
    const dirty = this._dirty;
    const heights = this.items.map((el) => {
      if (!full && !dirty.has(el)) {
        const c = this._hCache.get(el);
        if (c !== undefined) return c;
      }
      const h = el.offsetHeight;
      this._hCache.set(el, h);
      return h;
    });
    dirty.clear();
    this._fullDirty = false;

    const colH = new Array(cols).fill(0);
    this.items.forEach((el, i) => {
      let c = 0;
      for (let k = 1; k < cols; k++) if (colH[k] < colH[c]) c = k;      // 找最矮的欄
      const L = c * (colW + this.gap), T = colH[c];
      const p = this._pos.get(el);
      if (!p || p.l !== L || p.t !== T) {                               // 位置沒變就不寫
        el.style.left = L + 'px';
        el.style.top = T + 'px';
        this._pos.set(el, { l: L, t: T });
      }
      /* 定位完成才讓卡片現身（2026-08-10）。
         .gn-card 是 position: absolute，但 left/top 要等到這裡（rAF）才寫 ——
         在那之前所有卡片都疊在容器原點，畫面上會閃一下「一疊卡片」。
         addClass 是冪等的，之後每次重排重複加不會重跑動畫。 */
      el.classList.add('gn-placed');
      colH[c] += heights[i] + this.gap;
    });
    const H = Math.max.apply(null, colH);
    if (H !== this._lastH) { this.container.style.height = H + 'px'; this._lastH = H; }
  }
  /* ⚠️ 一定要把容器上的 load 監聽也拿掉，否則會變成「殭屍 masonry」。

     虛擬化模式下 makeGrid() 仍會建一個 MasonryLayout，
     renderVirtual() 隨即把它 destroy() —— 但容器（.gn-grid）還活著，
     而且卡片都不經過 masonry.add()，所以它的 items 永遠是空的。
     舊版 destroy() 沒移除 load 監聽，於是每當牆上任何一張圖載入完成：
       load（捕獲）→ scheduleLayout() → layout()
       → items.length === 0 → container.style.height = '0px'
     容器高度被歸零 → 不再撐開 → scrollHeight 改由「目前掛載的十幾張
     絕對定位卡片」決定 → 卡片一直掛載/卸載 → 捲軸拇指狂跳。

     實測：8 秒內 grid 高度 50173 → 0 → 50173，scrollHeight 變動 66 次，
     而 VirtualWall 自己一次高度都沒寫（heightWrites = 0）—— 兇手就是這裡。 */
  destroy() {
    this._destroyed = true;
    if (this._onLoad) this.container.removeEventListener('load', this._onLoad, true);
    if (this.ro) this.ro.disconnect();
    if (this._raf) cancelAnimationFrame(this._raf);
  }
}


/* ─────────────── 搬移區塊結束 ─────────────── */

module.exports = { MasonryLayout };

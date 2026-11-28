/* 瀑布流版面引擎 MasonryLayout 的排版計算（2026-11-29）。
   MasonryLayout 從 gallery.js 拆到 masonry.js 之後，可以不開 Obsidian、用替身物件單獨載入來測。
   這裡的預期值是**拆分當下的實際輸出**，目的是鎖住現有行為，不是規格；
   改了排版規則而讓這裡失敗，請確認是刻意的再更新預期值。

   替身只做到 MasonryLayout 會碰的部分：容器的 clientWidth／style／事件監聽／contains／empty()、
   卡片的 offsetHeight／style／classList，以及全域的 ResizeObserver 與 requestAnimationFrame。
   真正的量測（offsetHeight 從哪來、圖片 load 何時發生）只有在 Obsidian 裡才驗得到。 */
const path = require('path');
const assert = require('assert');
const SRC = process.argv[2] || path.join(__dirname, '..', 'src');

// ── 全域替身 ──
const rafQueue = [];
global.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
global.cancelAnimationFrame = () => {};
const flush = () => { while (rafQueue.length) rafQueue.shift()(); };
const observers = [];
global.ResizeObserver = class {
  constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
  observe(el) { this.el = el; }
  disconnect() { this.disconnected = true; }
};

function makeContainer(width) {
  const c = {
    clientWidth: width, style: {}, listeners: [], children: [],
    addEventListener(type, fn, cap) { this.listeners.push({ type, fn, cap }); },
    removeEventListener(type, fn, cap) { this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn && l.cap === cap)); },
    contains(node) { for (let n = node; n; n = n.parentElement) if (n === this) return true; return false; },
    empty() { this.children = []; },
  };
  return c;
}
function makeCard(container, h) {
  const classes = new Set();
  const el = {
    offsetHeight: h, style: {}, parentElement: container, measured: 0,
    classList: { add: (k) => classes.add(k), has: (k) => classes.has(k) },
    remove() { el.parentElement = null; },
  };
  // 記錄被量了幾次（驗證「只重量 dirty 的卡」）
  let _h = h;
  Object.defineProperty(el, 'offsetHeight', { get() { el.measured++; return _h; }, set(v) { _h = v; } });
  container.children.push(el);
  return el;
}
const pos = (el) => [el.style.left, el.style.top];

const { MasonryLayout } = require(path.join(SRC, 'masonry.js'));

let n = 0;
const ok = (name) => { console.log('  ✓ ' + name); n++; };
const eq = assert.deepStrictEqual;

// ── 預設值 ──
{
  const c = makeContainer(500);
  const m = new MasonryLayout(c);
  eq([m.gap, m.minCol, m.fixedCols], [10, 150, 0]);
  eq(c.style.position, 'relative');
  eq(c.listeners.map((l) => [l.type, l.cap]), [['load', true]]);
  ok('預設 gap 10、minCol 150、不固定欄數；容器設成 relative、捕獲階段監聽 load');
}

// ── 欄數、欄寬、放進最矮那一欄 ──
{
  // W=320、gap=10、minCol=100 → floor((320+10)/(100+10)) = 3 欄，欄寬 (320-20)/3 = 100
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const cards = [50, 30, 40, 20, 60].map((h) => { const el = makeCard(c, h); m.add(el); return el; });
  eq(cards[0].style.position, 'absolute');
  eq(rafQueue.length, 1, '同一幀內多次 add 只排一次 rAF');
  flush();
  eq(cards.map((el) => el.style.width), ['100px', '100px', '100px', '100px', '100px']);
  eq(cards.map(pos), [
    ['0px', '0px'], ['110px', '0px'], ['220px', '0px'],
    ['110px', '40px'],    // 第 4 張進最矮的第 2 欄（30+10）
    ['220px', '50px'],    // 第 5 張進最矮的第 3 欄（40+10）
  ]);
  // 容器高度＝最高那欄，**含**最後一張卡下面的那一個 gap（第 3 欄：40+10+60+10 = 120）
  eq(c.style.height, '120px');
  assert.ok(cards.every((el) => el.classList.has('gn-placed')), '定位後才加 gn-placed');
  ok('3 欄：欄寬平分扣掉 gap、每張卡放進最矮那一欄、容器高度＝最高欄（含尾端 gap）');
}

// ── 等高時取最左邊那欄 ──
{
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const cards = [10, 10, 10, 10].map((h) => { const el = makeCard(c, h); m.add(el); return el; });
  flush();
  eq(cards.map(pos), [['0px', '0px'], ['110px', '0px'], ['220px', '0px'], ['0px', '20px']]);
  ok('欄高相同時放最左邊那欄');
}

// ── fixedCols 蓋過自動欄數；minCol 比容器寬時至少 1 欄 ──
{
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 16, minCol: 100, fixedCols: 2 });
  const cards = [10, 20, 30].map((h) => { const el = makeCard(c, h); m.add(el); return el; });
  flush();
  eq(cards[0].style.width, '152px');   // (320-16)/2
  eq(cards.map(pos), [['0px', '0px'], ['168px', '0px'], ['0px', '26px']]);
  eq(c.style.height, '72px');          // 26+30+16
  ok('fixedCols=2：固定兩欄（手機用），忽略 minCol');

  const c2 = makeContainer(80);
  const m2 = new MasonryLayout(c2, { gap: 10, minCol: 300 });
  const a = makeCard(c2, 40); m2.add(a);
  const b = makeCard(c2, 40); m2.add(b);
  flush();
  eq([a.style.width, pos(b)], ['80px', ['0px', '50px']]);
  ok('minCol 大於容器寬：退成 1 欄，不會變 0 欄');
}

// ── 欄寬不是整數時照原樣寫 ──
{
  const c = makeContainer(300);
  const m = new MasonryLayout(c, { gap: 10, minCol: 90 });   // floor(310/100) = 3 欄，(300-20)/3 = 93.33…
  const el = makeCard(c, 10); m.add(el);
  const el2 = makeCard(c, 10); m.add(el2);
  flush();
  eq(el.style.width, (280 / 3) + 'px');
  eq(el2.style.left, (280 / 3 + 10) + 'px');
  ok('欄寬與 left 不取整（小數直接寫進 px）');
}

// ── 容器寬 0／沒有卡 ──
{
  const c = makeContainer(0);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const el = makeCard(c, 50); m.add(el);
  flush();
  eq([el.style.left, el.style.width, c.style.height], ['0', undefined, undefined]);
  ok('容器寬 0（隱藏中）：什麼都不寫，等之後有寬度再排');

  const c2 = makeContainer(300);
  const m2 = new MasonryLayout(c2);
  m2.layout();
  eq(c2.style.height, '0px');
  ok('沒有卡：容器高度歸 0');
}

// ── 只重量 dirty 的卡 ──
{
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const cards = [50, 30, 40].map((h) => { const el = makeCard(c, h); m.add(el); return el; });
  flush();
  // 第一次 layout 是全量（_fullDirty 初始為 true）
  eq(cards.map((el) => el.measured), [1, 1, 1]);

  // 改了高度但沒通知 → 用快取，位置與高度都不變
  cards[0].offsetHeight = 200;
  m.layout();
  eq(cards.map((el) => el.measured), [1, 1, 1]);
  eq(c.style.height, '60px');

  // noteChanged(那張卡底下的節點) → 只重量那一張
  const inner = { parentElement: cards[0] };
  m.noteChanged(inner);
  flush();
  eq(cards.map((el) => el.measured), [2, 1, 1]);
  eq(c.style.height, '210px');

  // 不在這面牆裡的節點 → 什麼都不做（不排 rAF）
  m.noteChanged({ parentElement: null });
  eq(rafQueue.length, 0);

  // noteChanged(null) → 全量重量
  m.noteChanged(null);
  flush();
  eq(cards.map((el) => el.measured), [3, 2, 2]);

  // 圖片 load（捕獲）→ 找到所屬的卡、只重量那一張
  const onLoad = c.listeners[0].fn;
  onLoad({ target: { parentElement: cards[2] } });
  flush();
  eq(cards.map((el) => el.measured), [3, 2, 3]);
  ok('只重量 dirty 的卡：沒通知用快取；noteChanged／load 只量那張；牆外節點不理；null 全量');
}

// ── 欄寬改變 → 全部重量 ──
{
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const cards = [50, 30].map((h) => { const el = makeCard(c, h); m.add(el); return el; });
  flush();
  c.clientWidth = 430;    // floor(440/110) = 4 欄，欄寬 (430-30)/4 = 100 → 欄寬沒變
  m.layout();
  eq(cards.map((el) => el.measured), [1, 1], '欄數變了但欄寬一樣 → 高度沿用快取');
  c.clientWidth = 210;    // floor(220/110) = 2 欄，欄寬 (210-10)/2 = 100 → 還是 100
  m.layout();
  eq(cards.map((el) => el.measured), [1, 1]);
  c.clientWidth = 300;    // 2 欄，欄寬 145 → 變了
  m.layout();
  eq(cards.map((el) => el.measured), [2, 2]);
  eq(cards[1].style.width, '145px');
  ok('欄寬真的變了才全量重量（只有欄數變、欄寬相同時沿用高度快取）');
}

// ── ResizeObserver：寬度沒變不排版 ──
{
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const ro = observers[observers.length - 1];
  eq(ro.el, c);
  m.add(makeCard(c, 10)); flush();
  ro.cb();
  eq(rafQueue.length, 0, '寬度跟上次一樣 → 不排');
  c.clientWidth = 400; ro.cb();
  eq(rafQueue.length, 1);
  flush();
  ok('ResizeObserver 只在容器寬度變了才排版');
}

// ── remove／clear／setMinCol ──
{
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const cards = [50, 30, 40].map((h) => { const el = makeCard(c, h); m.add(el); return el; });
  flush();
  m.remove(cards[1]);
  flush();
  eq([m.items.length, cards[1].parentElement, pos(cards[2])], [2, null, ['110px', '0px']]);
  ok('remove：拿掉那張、其餘往前補位');

  m.setMinCol(200);   // floor(330/210) = 1 欄
  flush();
  eq([cards[0].style.width, pos(cards[2])], ['320px', ['0px', '60px']]);
  ok('setMinCol：換最小欄寬後重排');

  m.clear();
  eq([m.items.length, c.children.length, c.style.height, m._lastW], [0, 0, '0px', 0]);
  ok('clear：清空卡片與容器、高度歸 0');
}

// ── destroy ──
{
  const c = makeContainer(320);
  const m = new MasonryLayout(c, { gap: 10, minCol: 100 });
  const ro = observers[observers.length - 1];
  const el = makeCard(c, 10); m.add(el);
  m.destroy();
  eq([c.listeners.length, ro.disconnected], [0, true]);
  flush();                 // destroy 前排的那一次 rAF 跑起來也不做事
  eq(el.style.left, '0');
  m.scheduleLayout();
  eq(rafQueue.length, 0);
  ok('destroy：移除 load 監聽（避免殭屍 masonry 把容器高度歸 0）、停 ResizeObserver、之後不再排版');
}

console.log(`masonry：${n} 項通過`);

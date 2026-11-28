/* 全文搜尋的純函式＋索引冒煙測試（2026-11-24）。
   搜尋從 gallery.js 拆到 search.js 之後，斷詞與摘要函式可以單獨載入來測。
   這裡的預期值是**拆分當下的實際輸出**，目的是鎖住現有行為，不是規格；
   改了斷詞或摘要的邏輯而讓這裡失敗，請確認是刻意的再更新預期值。

   ⚠️ 中文的 ICU 斷詞（Intl.Segmenter）結果取決於執行環境的 ICU 版本，
      Node 與 Obsidian（Electron）不一定相同。所以 CJK 案例只把 bigram 那一段
      （與 ICU 無關、由程式自己切的）比對到逐字，ICU 那一段只檢查「有出現」。 */
const Module = require('module');
const path = require('path');
const assert = require('assert');
const SRC = process.argv[2] || path.join(__dirname, '..', 'src');

// obsidian 替身（同 plugin-state.test.js）：大寫開頭給空 class，其餘給空函式
const klass = () => class { constructor() {} };
const obsidianStub = new Proxy({ Platform: { isMobile: false }, requestUrl: async () => ({ status: 404 }) }, {
  get(t, k) { if (k in t) return t[k]; if (/^[A-Z]/.test(String(k))) return (t[k] = klass()); return (t[k] = () => {}); },
});
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'obsidian') return 'obsidian';
  return origResolve.call(this, request, ...rest);
};
require.cache.obsidian = { id: 'obsidian', filename: 'obsidian', loaded: true, exports: obsidianStub };
global.window = { localStorage: { getItem: () => null } };   // i18n 載入時讀介面語言
global.document = { body: { classList: { contains: () => false } }, visibilityState: 'visible' };
global.navigator = { language: 'zh-TW' };

const S = require(path.join(SRC, 'search.js'));
const { gnTokenize, gnTokenizeQuery, gnCleanBody, gnSnippet, gnHighlightTerms } = S;

let n = 0;
const ok = (name) => { console.log('  ✓ ' + name); n++; };
const eq = assert.deepStrictEqual;
// out 的最後一段要逐字等於 tail（bigram 兜底一律接在 ICU 結果之後）
const endsWith = (out, tail) => eq(out.slice(-tail.length), tail);

// ── 斷詞 ──
{
  const out = gnTokenize('設計思考');
  endsWith(out, ['設計', '計思', '思考']);
  assert.ok(out.length > 3, '前面還有 ICU 切出的詞');
  ok('中文：bigram 兜底（設計思考 → 設計／計思／思考，接在 ICU 結果後面）');
}
{
  const out = gnTokenize('極簡直觀');
  endsWith(out, ['極簡', '簡直', '直觀']);
  assert.ok(out.includes('極簡') && out.includes('直觀'), 'ICU 切錯時，bigram 仍要補到「極簡」「直觀」');
  ok('中文：ICU 切錯的詞由 bigram 補回（極簡直觀）');
}
{
  eq(gnTokenize('字'), ['字', '字']);   // ICU 一份＋單字 run 直接推一份
  ok('中文：單一字元 → 原樣（ICU 與兜底各一份）');
}
{
  eq(gnTokenize('Hello World 2024'), ['hello', 'world', '2024']);
  eq(gnTokenize('foo_bar-baz'), ['foo_bar', 'baz']);
  eq(gnTokenize('café naïve'), ['café', 'naïve']);
  ok('英文與數字：轉小寫、依詞切開，不做 bigram');
}
{
  const out = gnTokenize('iPhone15 設計');
  eq(out[0], 'iphone15');
  endsWith(out, ['設計']);
  assert.ok(!out.includes('ip'), '英數不做 bigram');
  ok('中英混合：英數整詞、中文另補 bigram');
}
{
  const out = gnTokenize('カタカナ 한국어');
  endsWith(out, ['カタ', 'タカ', 'カナ', '한국', '국어']);
  ok('日文假名、韓文也走 CJK bigram');
}
{
  eq(gnTokenize(''), []);
  eq(gnTokenize(null), []);
  eq(gnTokenize(undefined), []);
  ok('空字串／null／undefined → 空陣列');
}

// ── 查詢斷詞 ──
{
  eq(gnTokenizeQuery('極簡'), ['極簡']);
  eq(gnTokenizeQuery('mag 032c'), ['mag', '032c']);
  eq(gnTokenizeQuery('的'), ['的', '的']);   // 全都是單字 → 原樣保留
  eq(gnTokenizeQuery(''), []);
  ok('查詢斷詞：有 2 字以上的 token 就丟掉單字；全是單字則保留');
}

// ── 高亮詞 ──
{
  eq(gnHighlightTerms(' Hello World '), ['hello world', 'hello', 'world']);
  eq(gnHighlightTerms(''), []);
  eq(gnHighlightTerms(null), []);
  const hl = gnHighlightTerms('設計思考');
  eq(hl[0], '設計思考');
  assert.ok(!hl.includes('計思'), '高亮刻意不用 bigram');
  for (let i = 1; i < hl.length; i++) assert.ok(hl[i - 1].length >= hl[i].length, '長的排前面');
  ok('高亮詞：完整查詢＋ICU 詞（≥2 字），不含 bigram，長的在前');
}

// ── 清內文 ──
{
  eq(gnCleanBody('---\nx: 1\n---\nhi ![[img/a.png|300]] [[Note|alias]] https://x.com/a ```code``` end'),
    'hi  img/a.png   Note      end');
  ok('清內文：去掉 frontmatter、程式碼區塊、網址；wiki-link 只留目標（別名丟掉）');
}

// ── 摘要 ──
{
  const raw = '---\ntags: [a]\n---\n' + 'A'.repeat(50) + ' 這裡有關鍵詞出現 ' + 'B'.repeat(200);
  // 命中位置往前留 24 字，總長 maxLen，前後被截掉就加「…」
  eq(gnSnippet(raw, ['關鍵詞'], 40), '…' + 'A'.repeat(20) + ' 這裡有關鍵詞出現 ' + 'B'.repeat(10) + '…');
  eq(gnSnippet(raw, [], 20), 'A'.repeat(20));        // 沒有詞 → 開頭
  eq(gnSnippet(raw, ['沒有'], 20), 'A'.repeat(20));  // 內文沒命中（只命中標題／標籤）→ 開頭
  ok('摘要：以命中處為中心截取，前後截斷加「…」；沒命中退回開頭');
}
{
  eq(gnSnippet('0123456789'.repeat(10) + 'HIT' + 'z'.repeat(10), ['hit'], 30), '…678901234567890123456789HITzzz…');
  ok('摘要：比對不分大小寫，片段保留原文大小寫');
}
{
  eq(gnSnippet('短文 關鍵詞', ['關鍵詞'], 140), '短文 關鍵詞');   // 命中在前 24 字內、全文比 maxLen 短 → 不加「…」
  eq(gnSnippet('aa bb   cc\n\ndd', ['cc'], 140), 'aa bb cc dd');   // 空白與換行壓成一個空格
  eq(gnSnippet('x'.repeat(300)), 'x'.repeat(140));                 // maxLen 預設 140
  eq(gnSnippet('---\na: 1\n---\n', ['x'], 10), '');                // 只有 frontmatter → 空字串
  ok('摘要：短文不加「…」、壓空白、預設 140 字、空內文回空字串');
}
{
  // 現況：只把內文轉小寫、不轉 terms。呼叫端傳的都是 gnHighlightTerms 的輸出（已小寫），所以實務上不會遇到。
  eq(gnSnippet('a'.repeat(100) + ' World', ['World'], 20), 'a'.repeat(20));
  ok('摘要（現況鎖定）：terms 含大寫時比對不到，退回開頭');
}

// ── 索引冒煙測試：經 gallery.js 載入，確認 initSearch() 注入的 tagsOf 真的接上 ──
(async () => {
  const _warn = console.warn; console.warn = () => {};
  require(path.join(SRC, 'gallery.js'));   // 載入時會呼叫 initSearch({ coverSrc, tagsOf, IMG_EXT })
  console.warn = _warn;
  const { TFile } = require('obsidian');
  const mk = (p) => Object.assign(new TFile(), {
    path: p, extension: p.split('.').pop(), basename: p.split('/').pop().replace(/\.[^.]+$/, ''), stat: { mtime: 1 },
  });
  const files = [mk('Design/設計思考.md'), mk('Food/拉麵.md'), mk('Note/magazine list.md')];
  const body = { 'Design/設計思考.md': '關於極簡直觀的介面', 'Food/拉麵.md': '豚骨湯頭', 'Note/magazine list.md': '032c and others' };
  const fcache = { 'Food/拉麵.md': { frontmatter: { tags: ['food/recipe'] } } };
  const app = {
    vault: {
      getMarkdownFiles: () => files,
      getFiles: () => files,
      cachedRead: async (f) => body[f.path],
      getAbstractFileByPath: (p) => files.find((f) => f.path === p) || null,
    },
    metadataCache: { getFileCache: (f) => fcache[f.path] || null },
    plugins: { plugins: {} },
  };
  const idx = new S.GnSearchIndex(app);
  const r = await idx.build();
  eq(r.files, 3);
  eq(idx.search('設計').map((h) => h.path)[0], 'Design/設計思考.md');
  eq(idx.search('直觀').map((h) => h.path), ['Design/設計思考.md']);
  ok('索引：檔名與內文都搜得到（含 ICU 切錯的「直觀」）');
  eq(idx.search('recipe').map((h) => h.path), ['Food/拉麵.md']);
  ok('索引：標籤搜得到 → gallery.js 注入的 tagsOf 有接上');
  eq(idx.search('mag').map((h) => h.path), ['Note/magazine list.md']);
  eq(idx.search('032').map((h) => h.path), ['Note/magazine list.md']);
  ok('索引：英數前綴展開（mag → magazine、032 → 032c）');
  idx.onFileDeleted(files[1]);
  eq(idx.search('豚骨'), []);
  ok('索引：刪除後搜不到');

  console.log(`\n${n} 項通過`);
})().catch((e) => { console.error(e); process.exit(1); });

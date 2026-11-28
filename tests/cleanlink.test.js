/* cleanlink.js 純函式（cleanUrl／cleanText）的離線測試（2026-11-24）。
   用一張「輸入 → 預期輸出」對照表，涵蓋常見追蹤參數、含中文的網址，以及不該被動到的功能參數。
   執行：node --no-warnings tests/cleanlink.test.js [src 資料夾] */
const Module = require('module');
const path = require('path');
const assert = require('assert');

// cleanlink.js 會 require('obsidian')，給一個最小的假模組（純函式用不到它）
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'obsidian') return 'obsidian';
  return origResolve.call(this, request, ...rest);
};
require.cache.obsidian = {
  id: 'obsidian', filename: 'obsidian', loaded: true,
  exports: { Notice: class {}, Setting: class {}, requestUrl: async () => ({ status: 404, text: '' }) },
};

const SRC = process.argv[2] || path.join(__dirname, '..', 'src');
const { cleanUrl, cleanText } = require(path.join(SRC, 'cleanlink.js'));

let n = 0;
const ok = (name) => { console.log('  ✓ ' + name); n++; };

/* ── cleanUrl：[輸入, 預期, 說明] ── 預期與輸入相同＝不該被動到 */
const URL_CASES = [
  // 常見追蹤參數
  ['https://a.com/p?utm_source=x&utm_medium=y&id=3', 'https://a.com/p?id=3', 'utm_* 刪掉、其他保留'],
  ['https://a.com/p?UTM_Source=x', 'https://a.com/p', '前綴比對不分大小寫'],
  ['https://a.com/p?fbclid=abc', 'https://a.com/p', '只剩追蹤碼 → 問號一起拿掉'],
  ['https://a.com/p?fbclid=1#sec', 'https://a.com/p#sec', '錨點保留'],
  ['https://a.com/p?gclid=1&msclkid=2&q=a', 'https://a.com/p?q=a', '廣告點擊碼'],
  ['https://www.threads.com/@u/post/abc?xmt=AQG&slof=1', 'https://www.threads.com/@u/post/abc', 'Threads 的 xmt／slof'],
  ['https://www.instagram.com/p/abc/?igsh=MTc4', 'https://www.instagram.com/p/abc/', 'Instagram 的 igsh'],
  ['https://www.youtube.com/watch?v=abc&si=xyz&t=30', 'https://www.youtube.com/watch?v=abc&t=30', 'YouTube：si 刪、v 與 t 留'],
  ['https://youtu.be/abc?si=xyz', 'https://youtu.be/abc', 'youtu.be 的 si'],
  ['https://x.com/u/status/1?s=20&t=abc', 'https://x.com/u/status/1', 'x.com 的 s／t'],
  ['https://www.amazon.co.jp/dp/B0?ref_=x&th=1', 'https://www.amazon.co.jp/dp/B0', 'Amazon 的 ref_／th'],
  ['https://example.com/p?pk_campaign=a&pk_kwd=b&x=1', 'https://example.com/p?x=1', 'Matomo 的 pk_campaign／pk_kwd'],
  ['https://example.com/p?at_medium=email&at_campaign=c', 'https://example.com/p', 'AT Internet 的 at_medium／at_campaign'],
  ['https://www.tiktok.com/@u/video/1?share_url=x&_r=1', 'https://www.tiktok.com/@u/video/1', 'TikTok 的 share_url'],
  ['https://medium.com/@a/post-123?source=rss', 'https://medium.com/@a/post-123', 'Medium 的 source'],

  // 含中文的網址
  ['https://zh.wikipedia.org/wiki/臺灣?utm_source=x', 'https://zh.wikipedia.org/wiki/臺灣', '路徑直接寫中文'],
  ['https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3?fbclid=1', 'https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3', '百分比編碼的中文原樣保留'],
  ['https://shop.tw/搜尋?q=咖啡&utm_source=ig', 'https://shop.tw/搜尋?q=咖啡', 'query 值是中文'],
  ['https://a.com/p?q=%2F%20&utm_source=x', 'https://a.com/p?q=%2F%20', '編碼不被正規化'],

  // 不該被動到的
  ['https://www.google.com/url?q=https://a.com&sa=D&usg=AOvVaw', 'https://www.google.com/url?q=https://a.com&sa=D&usg=AOvVaw', 'Google 轉址的 usg 是簽章'],
  ['https://medium.com/@a/post-123?sk=abc', 'https://medium.com/@a/post-123?sk=abc', 'Medium friend link 的 sk'],
  ['https://medium.com/@a/post-123?sk=abc&source=friends_link', 'https://medium.com/@a/post-123?sk=abc', 'Medium：sk 留、source 刪'],
  ['https://shop.test/item?pk_id=12', 'https://shop.test/item?pk_id=12', 'pk_ 開頭的功能參數（primary key）'],
  ['https://app.test/?at_time=3', 'https://app.test/?at_time=3', 'at_ 開頭的功能參數'],
  ['https://share.test/s?share_url=https%3A%2F%2Fa.com', 'https://share.test/s?share_url=https%3A%2F%2Fa.com', '一般網站的 share_url'],
  ['https://example.com/v?t=30&s=2', 'https://example.com/v?t=30&s=2', 'x.com 以外的 t／s'],
  ['https://example.com/v?si=1', 'https://example.com/v?si=1', 'YouTube／Spotify 以外的 si'],
  ['https://github.com/a/b?ref=main', 'https://github.com/a/b?ref=main', 'Amazon 以外的 ref'],
  ['https://scontent.cdninstagram.com/v/t51.jpg?_nc_oh=1&oe=2&utm_source=x', 'https://scontent.cdninstagram.com/v/t51.jpg?_nc_oh=1&oe=2&utm_source=x', 'CDN 圖床整個跳過（query 是簽章）'],
  ['http://localhost:3000/?utm_source=x', 'http://localhost:3000/?utm_source=x', '本機網址整個跳過'],
  ['https://a.com/plain', 'https://a.com/plain', '沒有 query'],
  ['https://a.com/p?id=1&page=2', 'https://a.com/p?id=1&page=2', '沒有追蹤碼'],
];

let fails = 0;
for (const [input, want, label] of URL_CASES) {
  const got = cleanUrl(input);
  if (got !== want) { fails++; console.error(`  ✗ cleanUrl（${label}）\n      輸入 ${input}\n      預期 ${want}\n      實際 ${got}`); }
}
assert.strictEqual(fails, 0, `cleanUrl 有 ${fails} 筆不符`);
ok(`cleanUrl 對照表 ${URL_CASES.length} 筆`);

// 沒東西可刪時回傳同一個字串（呼叫端用 === 判斷有沒有變動）
{
  const s = 'https://a.com/p?id=1';
  assert.strictEqual(cleanUrl(s), s);
  ok('沒有變動時原樣回傳');
}

// 使用者設定：永不刪／額外要刪
{
  const opt = { state: { cleanLinkKeep: 'fbclid', cleanLinkExtra: 'my_ref, src_id' } };
  assert.strictEqual(cleanUrl('https://a.com/p?fbclid=1&my_ref=2&src_id=3&x=4', opt), 'https://a.com/p?fbclid=1&x=4');
  assert.strictEqual(cleanUrl('https://medium.com/a?source=x', { state: { cleanLinkKeep: 'source' } }), 'https://medium.com/a?source=x');
  ok('使用者的「永不刪」優先、「額外要刪」生效');
}

/* ── cleanText：[輸入, 預期文字, 預期淨化數, 說明] ── */
const TEXT_CASES = [
  ['請看https://a.com/post?fbclid=abc，這篇很好。', '請看https://a.com/post，這篇很好。', 1, '網址後直接接全形標點'],
  ['看https://a.com/p?utm_source=ig這篇很好', '看https://a.com/p這篇很好', 1, 'query 後直接接中文、沒有標點'],
  ['See https://a.com/x?utm_medium=y.', 'See https://a.com/x.', 1, '句尾半形句點'],
  ['[標題](https://a.com/x?fbclid=1)', '[標題](https://a.com/x)', 1, 'Markdown 連結的右括號'],
  ['https://en.wikipedia.org/wiki/Foo_(bar)?utm_source=x', 'https://en.wikipedia.org/wiki/Foo_(bar)', 1, '網址內含成對括號'],
  ['A https://a.com/1?fbclid=1 B https://b.com/2?igsh=2 C', 'A https://a.com/1 B https://b.com/2 C', 2, '一行兩條網址'],
  ['（https://a.com/p?utm_source=x）', '（https://a.com/p）', 1, '全形括號包住'],
  ['「https://zh.wikipedia.org/wiki/臺灣?utm_source=x」', '「https://zh.wikipedia.org/wiki/臺灣」', 1, '中文路徑＋全形引號'],
  ['沒有網址的一段文字。', '沒有網址的一段文字。', 0, '沒有網址'],
  ['https://medium.com/@a/p?sk=abc 給你', 'https://medium.com/@a/p?sk=abc 給你', 0, '不該動的參數不算淨化'],
];

fails = 0;
for (const [input, want, count, label] of TEXT_CASES) {
  const r = cleanText(input);
  if (r.text !== want || r.count !== count) {
    fails++;
    console.error(`  ✗ cleanText（${label}）\n      輸入 ${input}\n      預期 ${want}（${count}）\n      實際 ${r.text}（${r.count}）`);
  }
}
assert.strictEqual(fails, 0, `cleanText 有 ${fails} 筆不符`);
ok(`cleanText 對照表 ${TEXT_CASES.length} 筆`);

console.log(`\n${n} 項全過`);

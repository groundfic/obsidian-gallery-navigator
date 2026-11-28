/* linkcard.js 快取邏輯的離線測試：用假的 obsidian 模組與假的網路，直接呼叫內部函式。 */
const Module = require('module');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const SRC = process.argv[2] || require('path').join(__dirname, '..', 'src');
const requests = [];          // 每次 requestUrl 的網址
let responder = () => ({ status: 404, text: '', headers: {} });

const obsidianStub = {
  Plugin: class {}, MarkdownView: class {}, Menu: class {}, Notice: class {},
  PluginSettingTab: class {}, Setting: class {},
  Platform: { isMobile: false },
  editorLivePreviewField: null,
  requestUrl: async (req) => { requests.push(req.url); return responder(req); },
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'obsidian') return 'obsidian';
  return origResolve.call(this, request, ...rest);
};
require.cache.obsidian = { id: 'obsidian', filename: 'obsidian', loaded: true, exports: obsidianStub };

// 極簡 DOMParser：只支援 parseMetadataFrom 用到的幾種選擇器
global.DOMParser = class {
  parseFromString(html) {
    const attr = (tag, name) => { const m = new RegExp(name + '=["\']([^"\']*)["\']', 'i').exec(tag); return m ? m[1] : null; };
    const find = (sel) => {
      let m = /^meta\[(property|name)="([^"]+)"\]$/.exec(sel);
      if (m) {
        const re = new RegExp('<meta[^>]*' + m[1] + '=["\']' + m[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '["\'][^>]*>', 'i');
        const tag = re.exec(html);
        return tag ? { getAttribute: (n) => attr(tag[0], n) } : null;
      }
      if (sel === 'title') { const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html); return t ? { textContent: t[1] } : null; }
      return null;
    };
    return { querySelector: find, querySelectorAll: () => [], documentElement: { textContent: html }, body: { firstElementChild: null } };
  }
};
global.navigator = { language: 'zh-TW' };
global.window = global;
const _warn = console.warn; console.warn = () => {};

// 載入 linkcard.js，並把內部函式額外匯出給測試用
const file = path.join(SRC, 'linkcard.js');
const code = fs.readFileSync(file, 'utf8') +
  '\nmodule.exports.__t = { state, fetchMeta, pruneCache, makeSlots, entryTtl, metaDiffers, MAX_CACHE_ENTRIES, META_TTL, REFRESH_RETRY,' +
  ' mergeDiskCache, isSafeImageUrl, isHttpUrl, extOfMime, urlHash, decodeHtml, fetchGenericMeta, findPastedLine, LinkCardModule,' +
  ' resolveImage, fetchImageBytes };';
const m = new Module(file, module);
m.filename = file;
m.paths = Module._nodeModulePaths(path.dirname(file));
m._compile(code, file);
const T = m.exports.__t;

const page = (title, img) => ({
  status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
  arrayBuffer: new TextEncoder().encode(`<html><head><title>${title}</title><meta property="og:title" content="${title}">` +
    (img ? `<meta property="og:image" content="${img}">` : '') + '</head><body></body></html>').buffer,
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const DAY = 864e5;
let saves = 0;
const reset = () => { T.state.cache = {}; T.state.save = () => { saves++; }; requests.length = 0; saves = 0; };

(async () => {
  let n = 0;
  const ok = (name) => console.log('  ✓ ' + name) || n++;

  // 1. 快取還新鮮 → 完全不發請求
  reset();
  T.state.cache['https://a.test/x'] = { ts: Date.now() - DAY, meta: { title: 'A', image: 'https://a.test/i.jpg', hostname: 'a.test', dims: { w: 800, h: 400 } } };
  let meta = await T.fetchMeta('https://a.test/x');
  assert.strictEqual(meta.title, 'A'); assert.strictEqual(requests.length, 0);
  ok('新鮮快取不發請求');

  // 2. 過期 → 立刻拿到舊資料，背景重抓；圖片網址沒變時沿用尺寸與主色
  reset();
  T.state.cache['https://a.test/x'] = { ts: Date.now() - 30 * DAY, meta: { title: '舊標題', image: 'https://a.test/i.jpg', hostname: 'a.test', dims: { w: 800, h: 400 }, tint: [1, 2, 3] } };
  responder = () => page('新標題', 'https://a.test/i.jpg');
  let refreshed = null;
  const t0 = Date.now();
  meta = await T.fetchMeta('https://a.test/x', (f) => { refreshed = f; });
  assert.strictEqual(meta.title, '舊標題', '應先回傳舊資料');
  assert.ok(Date.now() - t0 < 15, '舊資料應該立刻回來');
  await tick();
  assert.strictEqual(requests.length, 1, '背景應重抓一次');
  assert.ok(refreshed && refreshed.title === '新標題', '內容有變應通知重畫');
  assert.deepStrictEqual(refreshed.dims, { w: 800, h: 400 }, '圖片網址沒變 → 沿用尺寸');
  assert.deepStrictEqual(refreshed.tint, [1, 2, 3], '圖片網址沒變 → 沿用主色');
  assert.strictEqual(T.state.cache['https://a.test/x'].meta.title, '新標題');
  ok('過期快取：先顯示舊的、背景重抓、沿用尺寸與主色');

  // 3. 過期、重抓內容沒變 → 不通知重畫
  reset();
  T.state.cache['https://a.test/x'] = { ts: Date.now() - 30 * DAY, meta: { title: '一樣', image: 'https://a.test/i.jpg', hostname: 'a.test', description: '' } };
  responder = () => page('一樣', 'https://a.test/i.jpg');
  refreshed = null;
  await T.fetchMeta('https://a.test/x', (f) => { refreshed = f; });
  await tick();
  assert.strictEqual(refreshed, null);
  ok('重抓內容沒變不重畫');

  // 4. 過期、重抓失敗 → 保留原本好的資料，一天後再試
  reset();
  const good = { title: '好標題', image: 'https://a.test/i.jpg', hostname: 'a.test' };
  T.state.cache['https://a.test/x'] = { ts: Date.now() - 30 * DAY, meta: good };
  responder = () => ({ status: 503, text: '', headers: {} });
  refreshed = null;
  await T.fetchMeta('https://a.test/x', (f) => { refreshed = f; });
  await tick();
  const e4 = T.state.cache['https://a.test/x'];
  assert.strictEqual(e4.meta, good, '不該被失敗結果蓋掉');
  assert.strictEqual(refreshed, null);
  const left = T.entryTtl(e4) - (Date.now() - e4.ts);
  assert.ok(left > 0.9 * DAY && left <= DAY, '應在約一天後才再過期，實際剩 ' + (left / 36e5).toFixed(1) + 'h');
  requests.length = 0;
  await T.fetchMeta('https://a.test/x'); await tick();
  assert.strictEqual(requests.length, 0, '一天內不該再重打');
  ok('重抓失敗不蓋掉好資料，且不會每次開都重打');

  // 5. 沒有快取、抓取失敗 → 照舊記成 poor
  reset();
  responder = () => ({ status: 503, text: '', headers: {} });
  meta = await T.fetchMeta('https://dead.test/');
  assert.strictEqual(meta.poor, true); assert.strictEqual(T.state.cache['https://dead.test/'].fail, 1);
  ok('全新連結抓不到仍記為失敗（退避機制不變）');

  // 6. 同一網址同時要三次 → 只發一次
  reset();
  responder = () => page('T', '');
  await Promise.all([T.fetchMeta('https://b.test/'), T.fetchMeta('https://b.test/'), T.fetchMeta('https://b.test/')]);
  assert.strictEqual(requests.length, 1);
  ok('同網址並行去重');

  // 7. Threads 不再打 oEmbed；Instagram 照打
  reset();
  responder = (req) => (/oembed/.test(req.url)
    ? { status: 200, headers: {}, text: JSON.stringify({ author_name: 'u', html: '<p>hi</p>', thumbnail_url: 'https://cdninstagram.test/t.jpg' }) }
    : page('Threads 上的 X（@x）', 'https://cdninstagram.test/a.jpg'));
  await T.fetchMeta('https://www.threads.com/@x/post/abc?xmt=1');
  assert.ok(!requests.some((u) => /oembed/.test(u)), 'Threads 不該打 oEmbed：' + requests.join(' | '));
  assert.strictEqual(requests.length, 1);
  requests.length = 0;
  await T.fetchMeta('https://www.instagram.com/p/abc/?igsh=1');
  assert.ok(/instagram\.com\/api\/v1\/oembed/.test(requests[0]));
  assert.strictEqual(requests.length, 1, 'IG oEmbed 拿到圖就不必再抓整頁');
  ok('Threads 跳過失效的 oEmbed（1 次請求），Instagram 維持 oEmbed');

  // 8. 淘汰看「最後使用時間」
  reset();
  const now = Date.now();
  for (let i = 0; i < T.MAX_CACHE_ENTRIES + 2; i++) T.state.cache['https://c.test/' + i] = { ts: now - 40 * DAY + i, meta: { title: 't' + i, hostname: 'c.test', img: 'f' + i + '.jpg' } };
  // 第 0 筆抓取時間最舊，但剛剛才被看過
  await T.fetchMeta('https://c.test/0');
  assert.ok(T.state.cache['https://c.test/0'].at, '命中應記下使用時間');
  T.pruneCache();
  assert.strictEqual(Object.keys(T.state.cache).length, T.MAX_CACHE_ENTRIES);
  assert.ok(T.state.cache['https://c.test/0'], '剛用過的不該被淘汰');
  assert.ok(!T.state.cache['https://c.test/1'] && !T.state.cache['https://c.test/2'], '最久沒用的兩筆應被淘汰');
  assert.strictEqual(saves, 0, '只是看卡片不該觸發寫檔');
  ok('上限 ' + T.MAX_CACHE_ENTRIES + '、淘汰最久沒用的、瀏覽不寫檔');

  // 9. 兩組名額互不阻塞
  const a = T.makeSlots(1), b = T.makeSlots(1);
  await a.acquire();
  let got = false; b.acquire().then(() => { got = true; });
  let waited = false; a.acquire().then(() => { waited = true; });
  await tick(5);
  assert.ok(got && !waited); a.release(); await tick(5); assert.ok(waited);
  ok('meta 與圖片名額各自獨立');

  // ───── 2026-11-24 健檢修正 ─────

  // 10. 已標成失敗的空殼標題走退避，不再每次開都重抓
  reset();
  T.state.cache['https://www.youtube.com/watch?v=x'] = { ts: Date.now() - 60 * 1000, fail: 1,
    meta: { title: '- YouTube', image: '', hostname: 'youtube.com', poor: true } };
  assert.ok(T.entryTtl(T.state.cache['https://www.youtube.com/watch?v=x']) > 0, 'poor 的空殼標題應走 failTtl');
  await T.fetchMeta('https://www.youtube.com/watch?v=x'); await tick();
  assert.strictEqual(requests.length, 0, '退避期間不該重抓');
  // 沒標 poor 的舊空殼資料照舊立刻過期
  assert.strictEqual(T.entryTtl({ ts: Date.now(), meta: { title: '- YouTube', image: '', hostname: 'youtube.com' } }), 0);
  ok('空殼標題：失敗結果走退避；舊的未標記資料仍立刻過期');

  // 11. 副檔名白名單
  assert.strictEqual(T.extOfMime('image/jpeg'), 'jpg');
  assert.strictEqual(T.extOfMime('image/svg+xml'), 'svg');
  assert.strictEqual(T.extOfMime('image/png'), 'png');
  assert.strictEqual(T.extOfMime('image/webp; charset=x'), 'webp');
  assert.strictEqual(T.extOfMime('image/..\\..\\evil'), 'jpg');
  assert.strictEqual(T.extOfMime('image/x-icon'), 'jpg');
  assert.strictEqual(T.extOfMime(''), 'jpg');
  ok('快取副檔名只收白名單（jpeg→jpg、svg+xml→svg 不變）');

  // 12. 檔名雜湊：新命名與舊的「<32-bit>_<長度>」格式分得開
  const h = T.urlHash('https://a.test/x');
  assert.ok(/^[0-9a-z]+$/.test(h) && h.length >= 10, '應為 64 位元 base36：' + h);
  assert.notStrictEqual(T.urlHash('https://a.test/x'), T.urlHash('https://a.test/y'));
  assert.strictEqual(T.urlHash('https://a.test/x'), h, '同一網址要穩定');
  ok('圖檔名改用 64 位元雜湊');

  // 13. og:image 協定與私有網段
  for (const u of ['https://cdn.test/a.jpg', 'http://8.8.8.8/a.png', 'https://172.32.0.1/a', 'https://[2001:db8::1]/a'])
    assert.ok(T.isSafeImageUrl(u), '應允許：' + u);
  for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'data:image/png;base64,AA', 'http://localhost/a', 'http://a.localhost/a',
    'http://127.0.0.1/a', 'http://2130706433/a', 'http://10.1.2.3/a', 'http://172.16.0.1/a', 'http://172.31.255.255/a',
    'http://192.168.1.1/a', 'http://169.254.169.254/latest', 'http://0.0.0.0/', 'http://[::1]/a', 'http://[fd00::1]/a', 'http://[fe80::1]/a', '', 'not a url'])
    assert.ok(!T.isSafeImageUrl(u), '應擋下：' + u);
  assert.ok(T.isHttpUrl('https://a.test') && T.isHttpUrl('HTTP://a.test') && !T.isHttpUrl('javascript:alert(1)') && !T.isHttpUrl('file:///x'));
  ok('og:image 只收 http(s)、排除 localhost 與私有網段；開啟連結只收 http(s)');

  // 14. 抓回來的 og:image 不合格 → 當作沒有圖
  reset();
  responder = () => page('有標題', 'http://192.168.1.1/admin.png');
  meta = await T.fetchMeta('https://lan.test/');
  assert.strictEqual(meta.image, '', '私有網段的 og:image 應被清掉');
  ok('私有網段的 og:image 不會進快取');

  // 15. charset 帶引號
  const sjis = { status: 200, headers: { 'content-type': 'text/html; charset="Shift_JIS"' }, arrayBuffer: new Uint8Array([0x93, 0xfa, 0x96, 0x7b]).buffer };
  assert.strictEqual(T.decodeHtml(sjis), '日本');
  ok('charset="Shift_JIS" 帶引號也能正確解碼');

  // 16. 不是網頁的回應：不換 UA、不解析；檔名型網址先問 HEAD
  reset();
  const methods = [];
  responder = (req) => { methods.push(req.method || 'GET'); return { status: 200, headers: { 'content-type': 'application/pdf' }, arrayBuffer: new ArrayBuffer(10) }; };
  meta = await T.fetchMeta('https://files.test/download?id=1');
  assert.strictEqual(requests.length, 1, '非 HTML 回應應只打一次，實際 ' + requests.length);
  assert.ok(meta.poor);
  reset(); methods.length = 0;
  meta = await T.fetchMeta('https://files.test/report.pdf');
  assert.deepStrictEqual(methods, ['HEAD'], 'PDF 網址只該發 HEAD：' + methods.join(','));
  reset(); methods.length = 0;
  responder = (req) => { methods.push(req.method || 'GET'); return req.method === 'HEAD'
    ? { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } } : page('File:Example.jpg', 'https://upload.test/e.jpg'); };
  meta = await T.fetchMeta('https://wiki.test/wiki/File:Example.jpg');
  assert.deepStrictEqual(methods, ['HEAD', 'GET']);
  assert.strictEqual(meta.title, 'File:Example.jpg', '路徑像檔名、實際是網頁的照常抓');
  reset();
  responder = () => ({ status: 200, headers: { 'content-type': 'text/html' }, arrayBuffer: new ArrayBuffer(6 * 1024 * 1024) });
  meta = await T.fetchMeta('https://huge.test/');
  assert.strictEqual(requests.length, 1, '過大的回應不解析、不換 UA');
  ok('非網頁回應只打一次；PDF 只發 HEAD；維基百科 File: 頁照常抓；過大回應不解析');

  // 17. 取消旗標：逾時後迴圈不再發下一輪請求
  reset();
  const job = { cancelled: false };
  responder = () => { job.cancelled = true; return page('gen.test', ''); };   // 標題＝網域 → 本來會換下一個 UA
  await T.fetchGenericMeta('https://gen.test/', job);
  assert.strictEqual(requests.length, 1, '取消後不該再打下一輪，實際 ' + requests.length);
  reset();
  responder = () => page('gen.test', '');
  await T.fetchGenericMeta('https://gen.test/', { cancelled: false });
  assert.strictEqual(requests.length, 3, '沒取消時照舊三輪 UA');
  ok('逾時取消後 UA 迴圈立刻收手');

  // 18. 圖片下載失敗要求提早重抓（refetch）→ 先回舊資料、背景重抓
  reset();
  T.state.cache['https://www.instagram.com/p/abc/'] = { ts: Date.now() - 60 * 1000, refetch: true,
    meta: { title: '@u', description: 'hi', image: 'https://scontent.cdninstagram.com/old.jpg', hostname: 'instagram.com', showDesc: true, imgFail: Date.now(), imgFailN: 1 } };
  responder = (req) => (/oembed/.test(req.url)
    ? { status: 200, headers: {}, text: JSON.stringify({ author_name: 'u', html: '<p>hi</p>', thumbnail_url: 'https://scontent.cdninstagram.com/new.jpg' }) }
    : page('x', ''));
  refreshed = null;
  meta = await T.fetchMeta('https://www.instagram.com/p/abc/', (f) => { refreshed = f; });
  assert.strictEqual(meta.image, 'https://scontent.cdninstagram.com/old.jpg', '應先回舊資料');
  await tick();
  assert.ok(requests.length >= 1, 'refetch 標記應觸發重抓');
  assert.ok(refreshed && refreshed.image === 'https://scontent.cdninstagram.com/new.jpg', '拿到新網址應通知重畫');
  assert.ok(!refreshed.imgFail, '新網址不該帶著舊的失敗記錄');
  assert.ok(!T.state.cache['https://www.instagram.com/p/abc/'].refetch);
  ok('IG 圖片下載失敗後提早重抓 meta，拿到新網址');

  // 19. 重抓回來圖片網址沒變 → 失敗記錄跟著帶過去（退避不被重置）
  reset();
  const failAt = Date.now() - 1000;
  T.state.cache['https://www.instagram.com/p/same/'] = { ts: Date.now() - 60 * 1000, refetch: true,
    meta: { title: '@u', description: 'hi', image: 'https://scontent.cdninstagram.com/same.jpg', hostname: 'instagram.com', imgFail: failAt, imgFailN: 2 } };
  responder = (req) => (/oembed/.test(req.url)
    ? { status: 200, headers: {}, text: JSON.stringify({ author_name: 'u', html: '<p>hi</p>', thumbnail_url: 'https://scontent.cdninstagram.com/same.jpg' }) }
    : page('x', ''));
  await T.fetchMeta('https://www.instagram.com/p/same/'); await tick();
  const e19 = T.state.cache['https://www.instagram.com/p/same/'].meta;
  assert.strictEqual(e19.imgFail, failAt); assert.strictEqual(e19.imgFailN, 2);
  ok('同一個圖片網址重抓後，圖片失敗的退避照算');

  // 20. 存檔前合併磁碟上的版本
  {
    const mem = {
      a: { ts: 100, meta: { title: 'mem-a' } },
      b: { ts: 300, at: 10, meta: { title: 'mem-b' } },
      c: { ts: 100, meta: { title: 'mem-c' } },
    };
    const disk = {
      a: { ts: 200, meta: { title: 'disk-a' } },          // 磁碟較新 → 用磁碟的
      b: { ts: 300, at: 50, meta: { title: 'disk-b' } },  // 一樣新 → 留本機，但帶過較新的 at
      d: { ts: 1, meta: { title: 'disk-d' } },            // 別台新增 → 收進來
      e: { ts: 1, meta: { title: 'disk-e' } },            // 本機剛淘汰 → 不收
      f: { ts: 1 },                                       // 壞資料 → 略過
    };
    const keepB = mem.b;
    const n20 = T.mergeDiskCache(mem, disk, new Set(['e']));
    assert.strictEqual(n20, 2);
    assert.strictEqual(mem.a.meta.title, 'disk-a');
    assert.strictEqual(mem.b, keepB); assert.strictEqual(mem.b.meta.title, 'mem-b'); assert.strictEqual(mem.b.at, 50);
    assert.strictEqual(mem.c.meta.title, 'mem-c');
    assert.strictEqual(mem.d.meta.title, 'disk-d');
    assert.ok(!mem.e && !mem.f);
  }
  ok('合併：別台新增的保留、同 key 較新的為準、本機剛淘汰的不救回');

  // 21. 讀檔失敗不覆寫正本；之後讀得到就合併寫回；清快取照樣能歸零
  {
    const files = {};
    const writes = [];
    const adapter = {
      exists: async (p) => p in files,
      read: async (p) => files[p],
      write: async (p, d) => { writes.push(p); files[p] = d; },
    };
    const mod = new T.LinkCardModule({ app: { vault: { adapter } }, manifest: { dir: 'P' } });
    const P = mod.cachePath();
    files[P] = '{"cache": {"x": {"ts": 1, "meta": {"title": "X"}}'; // 截斷的 JSON（同步到一半）
    const data = await mod.loadCache();
    assert.deepStrictEqual(data.cache, {});
    assert.strictEqual(mod._loadFailed, true);
    T.state.cache = { y: { ts: 2, meta: { title: 'Y' } } };
    T.state.removed.clear();
    await mod.saveCache();
    assert.strictEqual(writes.length, 0, '讀不出來時不可以寫');
    assert.strictEqual(mod._dirty, true, '沒寫成要留著 dirty');
    files[P] = JSON.stringify({ cache: { x: { ts: 1, meta: { title: 'X' } } } });   // 同步完成
    await mod.saveCache();
    assert.strictEqual(writes.length, 1);
    const out = JSON.parse(files[P]).cache;
    assert.ok(out.x && out.y, '正本的 x 與本機新抓的 y 都要在');
    assert.strictEqual(mod._loadFailed, false);
    // 檔案不存在不算失敗
    const mod2 = new T.LinkCardModule({ app: { vault: { adapter } }, manifest: { dir: 'Q' } });
    await mod2.loadCache();
    assert.strictEqual(mod2._loadFailed, false);
  }
  ok('快取檔讀不出來時不覆寫正本，讀得到後合併寫回');

  // 22. 貼上插入：用網址重新定位
  {
    const lines = ['第一行', '前面多打了一行', 'https://www.threads.com/@x/post/abc', '', 'https://www.threads.com/@x/post/abcd', '尾巴'];
    const ed = { lineCount: () => lines.length, getLine: (i) => lines[i] };
    assert.strictEqual(T.findPastedLine(ed, ['https://www.threads.com/@x/post/abc'], 1), 2, '前方多了一行 → 跟著往下');
    assert.strictEqual(T.findPastedLine(ed, ['https://www.threads.com/@x/post/abc?xmt=1', 'https://www.threads.com/@x/post/abc'], 2), 2, '淨化過的版本也找得到');
    assert.strictEqual(T.findPastedLine(ed, ['https://www.threads.com/@x/post/zzz'], 2), -1, '網址被刪掉 → 放棄');
    lines.push('https://www.threads.com/@x/post/abc 又貼了一次');
    assert.strictEqual(T.findPastedLine(ed, ['https://www.threads.com/@x/post/abc'], 5), 6, '同一網址出現多次 → 取最靠近的');
    assert.strictEqual(T.findPastedLine(ed, ['https://www.threads.com/@x/post/abc'], 3), 2);
  }
  ok('貼上插入：位置用網址重新定位，不會插到 …/abcd 那行');

  // 23. 圖片下載失敗：IG 的圖 → meta 標記提早重抓、退避遞增
  reset();
  responder = () => ({ status: 403, headers: {}, arrayBuffer: new ArrayBuffer(0) });
  const igMeta = { title: '@u', description: 'hi', image: 'https://scontent.cdninstagram.com/dead.jpg', hostname: 'instagram.com' };
  T.state.cache['https://www.instagram.com/p/dead/'] = { ts: Date.now(), meta: igMeta };
  let r23 = await T.resolveImage('https://www.instagram.com/p/dead/', igMeta);
  assert.strictEqual(r23.src, '');
  assert.strictEqual(igMeta.imgFailN, 1);
  assert.strictEqual(T.state.cache['https://www.instagram.com/p/dead/'].refetch, true, 'Meta 系圖片失敗應要求重抓 meta');
  requests.length = 0;
  r23 = await T.resolveImage('https://www.instagram.com/p/dead/', igMeta);
  assert.strictEqual(requests.length, 0, '退避期間不重下載');
  igMeta.imgFail = Date.now() - 16 * 60 * 1000;   // 過了 15 分鐘
  await T.resolveImage('https://www.instagram.com/p/dead/', igMeta);
  assert.strictEqual(igMeta.imgFailN, 2, '連續失敗次數遞增');
  igMeta.imgFail = Date.now() - 16 * 60 * 1000;   // 第二級是 1 小時：16 分鐘後仍在退避中
  requests.length = 0;
  await T.resolveImage('https://www.instagram.com/p/dead/', igMeta);
  assert.strictEqual(requests.length, 0, '第二次失敗後退避拉長到 1 小時');
  // 一般網站的圖失敗不動 meta 的有效期
  const genMeta = { title: 'G', image: 'https://g.test/a.jpg', hostname: 'g.test', dims: null };
  T.state.cache['https://g.test/'] = { ts: Date.now(), meta: genMeta };
  global.Image = class { set src(v) { setTimeout(() => this.onerror && this.onerror(), 0); } };
  await T.resolveImage('https://g.test/', genMeta);
  assert.ok(!T.state.cache['https://g.test/'].refetch);
  assert.strictEqual(genMeta.imgFailN, 1);
  ok('圖片下載失敗：Meta 系要求提早重抓 meta，退避 15 分鐘 → 1 小時遞增');

  // 24. 本機圖檔不見 → 清掉本機圖欄位、改走重新下載
  reset();
  const prevAdapter = T.state.adapter, prevDir = T.state.imgDir;
  T.state.adapter = { getResourcePath: (p) => 'app://local/' + p };
  T.state.imgDir = 'D';
  responder = () => ({ status: 404, headers: {}, arrayBuffer: new ArrayBuffer(0) });
  const lm = { title: 'L', image: 'https://l.test/a.jpg', hostname: 'l.test', img: 'gone.jpg', imgFail: Date.now(), imgFailN: 3 };
  T.state.cache['https://l.test/'] = { ts: Date.now(), meta: lm };
  const r24 = await T.resolveImage('https://l.test/', lm);
  assert.ok(!lm.img, '載不到的本機圖應被清掉');
  assert.ok(requests.includes('https://l.test/a.jpg'), '應改走重新下載');
  assert.strictEqual(r24.src, '');
  assert.strictEqual(lm.imgFailN, 1, '舊的失敗記錄清掉後重新起算');
  T.state.adapter = prevAdapter; T.state.imgDir = prevDir;
  ok('本機圖檔載入失敗 → 清欄位、重新下載');

  // 25. 下載回來太大又解不開 → 不存；夠小的照存
  reset();
  global.createImageBitmap = async () => { throw new Error('cannot decode'); };
  responder = () => ({ status: 200, headers: { 'content-type': 'image/heic' }, arrayBuffer: new ArrayBuffer(400 * 1024) });
  assert.strictEqual(await T.fetchImageBytes('https://x.test/big', 'https://x.test/'), null, '縮不了又超過 300KB → 不存');
  responder = () => ({ status: 200, headers: { 'content-type': 'image/png' }, arrayBuffer: new ArrayBuffer(10 * 1024) });
  const small25 = await T.fetchImageBytes('https://x.test/small', 'https://x.test/');
  assert.ok(small25 && small25.ext === 'png', '小檔照存');
  // 窄長圖：PNG 檔頭寫 600×5000、只有 100KB → 以前不縮，現在要縮（解碼成功的話）
  const png = new Uint8Array(100 * 1024);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x02, 0x58, 0, 0, 0x13, 0x88]);
  let drawn = null;
  global.createImageBitmap = async () => ({ width: 600, height: 5000, close() {} });
  global.document = { createElement: () => ({ getContext: () => ({ drawImage: () => {} }),
    toBlob(cb) { drawn = { w: this.width, h: this.height }; cb({ arrayBuffer: async () => new ArrayBuffer(8) }); } }) };
  responder = () => ({ status: 200, headers: { 'content-type': 'image/png' }, arrayBuffer: png.buffer });
  const tall = await T.fetchImageBytes('https://x.test/tall', 'https://x.test/');
  assert.ok(tall && tall.ext === 'jpg', '窄長圖應被縮');
  assert.ok(drawn && drawn.h === 1280 && drawn.w === 154, '高度上限 1280：實際 ' + JSON.stringify(drawn));
  delete global.createImageBitmap; delete global.document; delete global.Image;
  ok('窄長圖加高度上限；解不開又太大的不存');

  console.warn = _warn;
  console.log(`\n${n} 項全過`);
})().catch((e) => { console.warn = _warn; console.error('✗ 失敗：', e.message); process.exit(1); });

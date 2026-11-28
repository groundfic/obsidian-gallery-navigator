/* 翻譯字典完整性的離線測試（2026-11-24）
 *
 * 規則（見 src/i18n.js 開頭）：程式裡一律寫英文原文 t('Search notes')，查不到翻譯就回傳英文。
 * 所以漏翻不會壞掉、也不會報錯 —— 只會在中文介面裡默默冒出一句英文，很難靠肉眼發現。
 * 這支把 src/*.js、src/*.ts 裡所有 t('…')／t("…") 的字面值 key 掃出來，和 ZH_TW 字典比對，
 * 程式用到但字典沒有的就失敗，並列出檔名、行號與 key。
 *
 * 只比對「字面值」呼叫。t(SORTS[k].label)、t(label)、t(n + ' columns') 這類動態組出來的 key
 * 靜態分析看不出值是什麼，一律略過（只統計數量），不算失敗。
 * 想讓動態 key 也被檢查，就把它改寫成 t('{{n}} columns', { n }) 這種字面值＋變數的寫法。
 *
 *   node tests/i18n.test.js [src 資料夾]
 */
const fs = require('fs');
const path = require('path');

const SRC = process.argv[2] || path.join(__dirname, '..', 'src');
const { ZH_TW } = require(path.join(SRC, 'i18n.js'));
if (!ZH_TW || typeof ZH_TW !== 'object') {
  console.error('  ✗ src/i18n.js 沒有匯出 ZH_TW，無法比對');
  process.exit(1);
}

// 把 JS 字串字面值的內容還原成實際字串（只處理字典裡會出現的跳脫）
function unescape(s) {
  return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (m, e) => {
    if (e[0] === 'u' && e.length > 1) return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16));
    if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    return { n: '\n', t: '\t', r: '\r', '0': '\0' }[e] ?? e;
  });
}

/* 粗略去掉註解，避免「改成 t('…')」這類寫在註解裡的範例被當成呼叫。
   逐字元走一遍、跳過字串與樣板字面值，才不會把網址裡的 // 當成註解開頭。
   不處理正規表示式字面值：src 裡的 regex 不含引號＋t( 的組合，誤判的代價也只是多比對一個 key。 */
function stripComments(code) {
  let out = '';
  for (let i = 0; i < code.length; i++) {
    const c = code[i], d = code[i + 1];
    if (c === '/' && d === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && d === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end < 0 ? code.length : end + 2;
      out += code.slice(i, stop).replace(/[^\n]/g, ' ');   // 保留換行，行號才對得上
      i = stop - 1;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c) { if (code[j] === '\\') j++; if (c !== '`' && code[j] === '\n') break; j++; }
      out += code.slice(i, j + 1);
      i = j;
    } else out += c;
  }
  return out;
}

// t( 前面不能是識別字字元或「.」：排除 setText(、tg.t( 之類
const CALL = /(?<![\w$.])t\(\s*/g;
const LITERAL = /^(['"])((?:\\[\s\S]|(?!\1)[^\\\n])*)\1\s*[,)]/;

const files = fs.readdirSync(SRC).filter((f) => /\.(js|ts)$/.test(f) && f !== 'i18n.js').sort();
const missing = [];
let literal = 0, dynamic = 0;
const used = new Set();

for (const f of files) {
  const code = stripComments(fs.readFileSync(path.join(SRC, f), 'utf8'));
  let m;
  CALL.lastIndex = 0;
  while ((m = CALL.exec(code))) {
    const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 2000);
    const lit = LITERAL.exec(rest);
    if (!lit) { dynamic++; continue; }       // 非字面值（變數、串接）→ 無法靜態比對，略過
    literal++;
    const key = unescape(lit[2]);
    used.add(key);
    if (!Object.prototype.hasOwnProperty.call(ZH_TW, key)) {
      const line = code.slice(0, m.index).split('\n').length;
      missing.push({ file: f, line, key });
    }
  }
}

console.log(`  掃描 ${files.length} 個檔案：字面值呼叫 ${literal} 處（${used.size} 個不同 key）、動態 key ${dynamic} 處（略過）`);

if (missing.length) {
  console.error(`\n  ✗ 有 ${missing.length} 處用到的 key 不在 ZH_TW 字典裡：`);
  for (const { file, line, key } of missing) console.error(`      src/${file}:${line}  ${JSON.stringify(key)}`);
  console.error('');
  process.exit(1);
}
console.log('  ✓ 程式用到的字面值 key 全部都有繁體中文翻譯');
console.log('\n1 項全過');

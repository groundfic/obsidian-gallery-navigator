/* 發版腳本 —— 用法：npm run release 0.2.1
 *
 * 版本號散在三個檔案裡，漏改任何一個都會出事：
 *   manifest.json  Obsidian 判斷「有沒有新版」的依據
 *   package.json   保持一致（CI 不檢查，但不同步很容易混淆）
 *   versions.json  版本 → 最低 Obsidian 版本的對照表，
 *                  舊版 Obsidian 的使用者靠它自動裝到相容的舊版外掛
 *
 * ⚠️ 外掛上架後，修好 bug **一定要發新版號**，不可以偷改既有 release 的資產：
 *    使用者的 Obsidian 是比對版本號來判斷有無更新的，偷改的話他們永遠收不到。
 *
 * 這支只做本機的準備（改版號 → build → commit → 打 tag），
 * 推不推由你決定；推上去之後 CI 會自動建置、簽章並建立 release。
 *
 * 2026-11-24：開頭多檢查「目前在 main 分支」；改版號之後任何一步失敗（建置、commit），
 * 三個版號檔會自動還原成原本的內容，不會留下「版號改了、卻沒建置也沒提交」的半套狀態。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { execSync } from 'child_process';

const sh = (cmd) => execSync(cmd, { encoding: 'utf8' }).trim();
const die = (msg) => { console.error(`\n  ✗ ${msg}\n`); process.exit(1); };

const version = (process.argv[2] || '').trim();

if (!version) die('請指定版本號，例如：npm run release 0.2.1');
if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  die(`版本號格式不對：${version}（要像 0.2.1；Obsidian 的 tag 不加 v 前綴）`);
}

// 1. 必須在 main 分支 —— 提示的推送指令是 git push origin main，
//    在別的分支上發版，tag 會打在一個不會進 main 的 commit 上
let branch = '';
try { branch = sh('git rev-parse --abbrev-ref HEAD'); } catch (e) { die('讀不到目前的 git 分支，請確認這裡是 git repo'); }
if (branch !== 'main') die(`目前在 ${branch === 'HEAD' ? '分離的 HEAD（detached）' : `${branch} 分支`}，發版只能在 main 上做：git switch main`);

// 2. 工作區必須乾淨 —— 否則會把無關的改動一起 commit 進版本提交
//    （這也是下面失敗時能放心還原的前提：開跑前沒有任何未提交的東西）
const dirty = sh('git status --porcelain');
if (dirty) die(`工作區有未提交的變更，請先處理：\n${dirty.split('\n').map((l) => '      ' + l).join('\n')}`);

// 3. tag 不可重複（已發布的版本絕不能覆蓋）
let tagExists = false;
try { execSync(`git rev-parse -q --verify refs/tags/${version}`, { stdio: 'ignore' }); tagExists = true; } catch (e) {}
if (tagExists) die(`tag ${version} 已存在。已發布的版本不可覆蓋，請改用新的版號。`);

// 原始文字整份留著，失敗時原封不動寫回（連縮排、結尾換行都不變）
// package-lock.json（2026-11-29 起有這個檔）裡也記著版號，不跟著改的話會和 package.json 對不上；
// 沒有 lockfile 的舊狀態照樣能跑，所以用「有才處理」。
const VERSION_FILES = ['manifest.json', 'package.json', 'versions.json'];
if (existsSync('package-lock.json')) VERSION_FILES.push('package-lock.json');
const originals = Object.fromEntries(VERSION_FILES.map((f) => [f, readFileSync(f, 'utf8')]));
const manifest = JSON.parse(originals['manifest.json']);
const pkg = JSON.parse(originals['package.json']);
const versions = JSON.parse(originals['versions.json']);
const prev = manifest.version;

// 4. 新版號必須比目前的大（避免手滑往回發）
const cmp = (a, b) => {
  const pa = a.split(/[.-]/).map((n) => (isNaN(+n) ? n : +n));
  const pb = b.split(/[.-]/).map((n) => (isNaN(+n) ? n : +n));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
};
if (cmp(version, prev) <= 0) die(`新版號 ${version} 沒有大於目前的 ${prev}`);

console.log(`\n  發版 ${prev} → ${version}（minAppVersion ${manifest.minAppVersion}）\n`);

/* 從這裡開始會動到檔案：任何一步失敗都把三個版號檔還原。
   已經 commit 成功、只差 tag 沒打成的話就不自動還原 —— 那時版號已經在 commit 裡，
   改工作區只會讓工作區和 commit 對不上，改成告訴你怎麼收尾。 */
let step = '';
let committed = false;
try {
  // 5. 同步三個檔案（保持 2 空格縮排與結尾換行，避免無謂的 diff 噪音）
  step = '同步版號';
  manifest.version = version;
  pkg.version = version;
  versions[version] = manifest.minAppVersion;
  writeFileSync('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
  writeFileSync('versions.json', JSON.stringify(versions, null, 2) + '\n');
  if (originals['package-lock.json']) {
    const lock = JSON.parse(originals['package-lock.json']);
    lock.version = version;
    if (lock.packages && lock.packages['']) lock.packages[''].version = version;
    writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\n');
  }
  console.log('  ✓ manifest.json / package.json / versions.json 已同步');

  // 6. 重新建置，讓產物與這個版本一致
  step = '建置（npm run build）';
  execSync('npm run build', { stdio: 'inherit' });

  // 7. commit + 打 tag（不自動推，留一個反悔的機會）
  step = 'git commit';
  execSync(`git add -A`, { stdio: 'inherit' });
  execSync(`git commit -q -m "chore: release ${version}"`, { stdio: 'inherit' });
  committed = true;
  step = 'git tag';
  execSync(`git tag ${version}`, { stdio: 'inherit' });
} catch (e) {
  if (committed) {
    die(`${step}失敗：${e.message}
      版本提交「chore: release ${version}」已經建立，只差 tag。可以：
        補打 tag：git tag ${version}
        或放棄這次發版：git reset --hard HEAD~1`);
  }
  for (const f of VERSION_FILES) writeFileSync(f, originals[f]);
  // git add -A 若已執行，把暫存區退回（開跑前工作區是乾淨的，不會退到別人的東西）
  try { execSync('git reset -q', { stdio: 'ignore' }); } catch (e2) {}
  die(`${step}失敗：${e.message}
      已把 manifest.json / package.json / versions.json 還原成 ${prev}。
      建置產物（main.js、styles.css）可能已被改寫 —— 它們不在版控裡（2026-11-29 起），
      修好問題後重跑 npm run build 就會重新產生。`);
}

console.log(`
  ✓ 已 commit 並打上 tag ${version}

  確認無誤後推上去，CI 會自動建置、簽章並建立 release：

      git push origin main && git push origin ${version}

  想反悔（推之前都還來得及）：

      git tag -d ${version} && git reset --hard HEAD~1
`);

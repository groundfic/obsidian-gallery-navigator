#!/bin/bash
# 離線測試，不需要開 Obsidian。
#   bash tests/run.sh      （或 npm test）
#
# 2026-11-24 改寫：以前用 set -e，第一組失敗（或沒裝 Playwright）整串就中止，
# 後面的測試永遠跑不到。現在每組各自執行、各記一筆 通過／失敗／略過，最後印總表；
# 只有出現「失敗」才以非零結束碼結束，「略過」不算失敗。
#
# • Node 測試：自動跑 tests/*.test.js 全部（新增測試檔不必回來改這支），純 node、免安裝。
#   標題寫在下面的 node_title()；沒寫標題的就印檔名。
# • Python 測試（無頭瀏覽器）：需要 Python 版的 Playwright——
#     pip install playwright && playwright install chromium
#   偵測不到就整組標成「略過」並印出安裝方法，不算失敗。
#   這兩組讀的是建置出來的 styles.css，所以改過 CSS 要先 npm run build 再跑。
cd "$(dirname "$0")/.." || exit 1

# bash 3.2（macOS 內建）沒有關聯陣列，標題用 case 對照
node_title() {
  case "$1" in
    linkcard-cache.test.js) echo "連結卡快取（過期先顯示、背景重抓、Threads／IG 請求數、淘汰順序）" ;;
    statesync.test.js)      echo "設定合併（三方合併的純函式）" ;;
    plugin-state.test.js)   echo "兩台裝置共用 data.json（用外掛真正的存檔／拉取方法）" ;;
    og-downscale.test.js)   echo "og-cache 要不要縮（檔頭讀尺寸＋判斷規則）" ;;
    i18n.test.js)           echo "翻譯字典完整性（程式用到的 t('…') 都要有繁體中文）" ;;
    *)                      echo "$1" ;;
  esac
}

RESULTS=()   # 每筆：「狀態<TAB>標題」
FAILED=0

record() {   # record <PASS|FAIL|SKIP> <標題>
  RESULTS+=("$1	$2")
  [ "$1" = FAIL ] && FAILED=$((FAILED + 1))
  return 0
}

run_one() {  # run_one <標題> <指令…>
  local title="$1"; shift
  echo
  echo "== $title"
  if "$@"; then record PASS "$title"; else record FAIL "$title"; fi
}

# ── Node 測試 ──
for f in tests/*.test.js; do
  [ -e "$f" ] || continue
  run_one "$(node_title "$(basename "$f")")" node --no-warnings "$f"
done

# ── Python 測試（需要 Playwright）──
PY_TESTS=(
  "tests/reorder-harness.py|手機資料夾排序（無頭瀏覽器模擬觸控）"
  "tests/hover-sticky.py|手機點過之後 hover 不黏住、桌機 hover 還在"
  "tests/linkcard-img.py|連結卡的小圖示不會被主題的「圖片滿寬」規則拉長"
  "tests/native-chrome.py|手機原生介面（Obsidian 1.16）不蓋住畫廊的內容與工具列"
)
if command -v python3 >/dev/null 2>&1 && python3 -c "import playwright" >/dev/null 2>&1; then
  for entry in "${PY_TESTS[@]}"; do
    run_one "${entry#*|}" python3 "${entry%%|*}"
  done
else
  echo
  echo "== 略過 Python 測試：找不到 Python 版的 Playwright"
  echo "   要跑的話先安裝：pip install playwright && playwright install chromium"
  for entry in "${PY_TESTS[@]}"; do record SKIP "${entry#*|}"; done
fi

# ── 總表 ──
echo
echo "================ 總表 ================"
pass=0; skip=0
for r in "${RESULTS[@]}"; do
  status="${r%%	*}"; title="${r#*	}"
  case "$status" in
    PASS) label="通過"; pass=$((pass + 1)) ;;
    FAIL) label="失敗" ;;
    SKIP) label="略過"; skip=$((skip + 1)) ;;
  esac
  printf '  %s  %s\n' "$label" "$title"
done
echo "--------------------------------------"
echo "  通過 $pass、失敗 $FAILED、略過 $skip（共 ${#RESULTS[@]} 組）"

[ "$FAILED" -eq 0 ]

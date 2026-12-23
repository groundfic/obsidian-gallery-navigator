"""手機「原生介面」（Obsidian 1.16 起）下，畫廊不能被系統原生元件蓋住（無頭瀏覽器，不碰使用者的 Obsidian）。

檢查：① 內容從原生 vault 名稱下方開始 ② 工具列按鈕整顆在原生底部按鈕的擋點擊層之上
      ③ 最後一列捲得到工具列上方 ④ 沒有原生介面時（舊版或使用者關掉），工具列仍貼底
      ⑤ 工具列每顆按鈕的面板都整個落在側欄看得見的範圍裡
      ⑥ 卡片牆表頭的「‹」看得到、點得到，按了（或按標題）會回資料夾欄；停在資料夾欄時轉成「›」

用法：python3 tests/native-chrome.py [--host 檔案.css …] [--css styles.css] [--shots 資料夾]
  --host   改用真正的 Obsidian app.css／主題／片段（預設用下面節錄的規則，repo 裡不放別人的整份樣式）
"""
import argparse, pathlib, re, tempfile
from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument('--host', nargs='*'); ap.add_argument('--css'); ap.add_argument('--js'); ap.add_argument('--shots'); ap.add_argument('--engine', default='chromium')
A = ap.parse_args()
ROOT = pathlib.Path(__file__).resolve().parent.parent
TOP, BOTTOM, W, H = 62, 34, 338, 874          # iPhone 安全區與側欄大小
VIEW_W = 402                                  # 側欄視窗與整支手機同寬，只露出左邊 W
HEADER_BOTTOM = TOP + 44                      # 原生 vault 名稱列的下緣（按鈕高 44）
STRIP = 76 + 8                                # 原生底部按鈕佔的高度（.workspace-drawer-bottom-strip）

# 節錄自 Obsidian 1.16.2 的 app.css，只留與位置有關的
HOST = """
* { box-sizing: border-box } body { margin:0; --size-4-2:8px; --size-4-4:16px; --view-header-height:52px;
  --safe-area-inset-top:62px; --safe-area-inset-bottom:34px; --background-primary:#fff; --background-secondary:#f4f4f4; --text-normal:#111 }
.workspace-drawer { position:fixed; top:0; bottom:0; display:flex; overflow:hidden; width:100% }
.workspace-drawer-inner { flex:1 1 auto; overflow:hidden; display:flex; flex-direction:column; position:relative;
  padding-top:max(var(--size-4-2),var(--safe-area-inset-top)); padding-bottom:max(var(--safe-area-inset-bottom),var(--size-4-4)) }
.workspace-drawer-tab-container { position:relative; flex:1 0 0 }
.workspace-drawer-tab-container > * { position:absolute; top:0; left:0; width:100%; height:100% }
.workspace-drawer-active-tab-container { display:flex; flex-direction:column }
.workspace-drawer-active-tab-content { flex:1 0 0; overflow:auto; display:flex }
.workspace-drawer-active-tab-content > * { flex:1 0 0; width:100%; height:100% }
.workspace-drawer-bottom-strip { position:absolute; left:0; right:0; bottom:0; z-index:1 }
.workspace-leaf-content { height:100%; overflow:hidden }
body.is-sidebar-web-view.has-native-chrome.is-phone:not(.is-android) .workspace-drawer .workspace-drawer-inner {
  padding-top:calc(var(--safe-area-inset-top) + var(--view-header-height) - var(--size-4-2)); padding-bottom:0 }
body.is-sidebar-web-view.has-native-chrome.is-phone:not(.is-android) .workspace-drawer .workspace-drawer-bottom-strip { height:84px }
"""

def env(css):   # 無頭瀏覽器沒有瀏海，安全區直接代入數字
    for k, v in (('top', TOP), ('bottom', BOTTOM), ('left', 0), ('right', 0)):
        css = re.sub(r'env\(\s*safe-area-inset-%s\s*(,[^)]*)?\)' % k, f'{v}px', css)
    return css

def page_html(host, css, native):
    cls = 'theme-light is-mobile is-phone is-ios gn-drawer-skin' + (' has-native-chrome is-sidebar-web-view' if native else '')
    rows = ''.join(f'<div class="gn-tnode" data-gn-folder="{i}"><span class="gn-tslot"></span><span class="gn-tname">資料夾 {i}</span></div>' for i in range(30))
    cards = ''.join(f'<div class="gn-card gn-placed" style="position:absolute;width:calc(50% - 8px);left:{"0" if i % 2 == 0 else "calc(50% + 8px)"};top:{i // 2 * 171}px;height:155px"><div class="gn-body"><div class="gn-title">筆記標題 {i}</div><div class="gn-preview">內文預覽</div></div></div>' for i in range(14))
    chrome = '' if not native else f'''<div style="position:fixed;z-index:99999;left:28px;top:{TOP + 10}px;font:600 19px sans-serif">Yaoting ⌄</div>
<div style="position:fixed;z-index:99999;left:28px;width:{W - 56}px;bottom:28px;height:48px;display:flex;gap:12px;pointer-events:none">
<i style="flex:1;border-radius:24px;background:#fffd;box-shadow:0 0 3px #0005"></i><i style="width:48px;border-radius:24px;background:#fffd;box-shadow:0 0 3px #0005"></i><i style="width:48px;border-radius:24px;background:#fffd;box-shadow:0 0 3px #0005"></i></div>'''
    btns = ''.join('<div class="gn-btn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="3"/></svg></div>' for _ in range(5))
    return f'''<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>{env(host)}</style><style>{env(css)}</style>
<style>*{{transition:none!important;animation:none!important}}</style>
<body class="{cls}" style="--safe-area-inset-top:{TOP}px;--safe-area-inset-bottom:{BOTTOM}px"><div class="app-container"><div class="horizontal-main-container"><div class="workspace">
<div class="workspace-drawer mod-left mod-primary" style="width:{W}px;max-width:none"><div class="workspace-drawer-inner"><div class="workspace-drawer-tab-container">
<div class="workspace-drawer-active-tab-container"><div class="workspace-drawer-active-tab-content"><div class="workspace-leaf"><div class="workspace-leaf-content gn-leaf" style="display:flex;flex-direction:column;min-height:0">
<div class="view-content gn-root"><div class="gn-bar">{btns}</div><div class="gn-split" data-pane="tree"><div class="gn-tree"><div class="gn-tree-scroll">{rows}</div></div>
<div class="gn-main"><div class="gn-main-head gn-head-has-acts"><span class="gn-bar-title-text">Project</span></div><div class="gn-grid" style="height:1200px">{cards}</div></div></div></div>
</div></div></div><div class="workspace-drawer-bottom-strip"></div></div></div></div></div></div></div></div>{chrome}</body>'''

MEASURE = """() => { const q = (s) => document.querySelector(s).getBoundingClientRect(), sc = document.querySelector('.gn-tree-scroll'), mn = document.querySelector('.gn-main');
  const btn = q('.gn-btn'), bar = q('.gn-bar'), hit = document.elementFromPoint(btn.left + btn.width / 2, btn.bottom - 2);
  const r = { row: q('.gn-tnode').top, head: q('.gn-main-head').top, btnTop: btn.top, btnBottom: btn.bottom, barBottom: bar.bottom,
    hit: !!(hit && hit.closest('.gn-btn')), cardLeft: q('.gn-card').left - q('.gn-main').left };
  sc.scrollTop = 1e6; mn.scrollTop = 1e6;
  r.lastRow = [...document.querySelectorAll('.gn-tnode')].pop().getBoundingClientRect().bottom; r.grid = q('.gn-grid').bottom; sc.scrollTop = 0; mn.scrollTop = 0; return r; }"""

# 從 gallery.js 原文取出定位函式，對每顆按鈕各開一次面板
POPS = """(src) => { HTMLElement.prototype.addClass = function (c) { this.classList.add(c); }; HTMLElement.prototype.toggleClass = function (c, v) { this.classList.toggle(c, v); };
  const place = new Function('return class {' + src + '}')().prototype.placePopover, res = [];
  for (const a of document.querySelectorAll('.gn-btn')) { document.querySelectorAll('.gn-more-pop').forEach((e) => e.remove());
    const p = document.createElement('div'); p.className = 'gn-more-pop'; document.body.appendChild(p);
    for (const t of ['1 欄', '2 欄', '3 欄', '顯示被隱藏的資料夾', '定位目前筆記', '重新整理']) p.insertAdjacentHTML('beforeend', '<div class="gn-more-row"><span class="gn-more-text">' + t + '</span><span class="gn-more-check">✓</span></div>');
    place(p, a); const q = p.getBoundingClientRect(); res.push([q.left, q.right, q.top, q.bottom - a.getBoundingClientRect().top]); }
  return res; }"""
js = pathlib.Path(A.js or ROOT / 'src/gallery.js').read_text(encoding='utf-8')
def method(name):
    i = js.index(f'\n  {name}('); return js[i:js.index('\n  }\n', i) + 5]
PLACE = method('placePopover')
BACK = """(src) => { const P = HTMLElement.prototype; P.addClass = function (...c) { this.classList.add(...c); }; P.setAttr = P.setAttribute;
  P.createDiv = function (c) { const e = document.createElement('div'); e.className = c; this.appendChild(e); return e; };
  const setIcon = (el, n) => { el.innerHTML = '<svg data-i="' + n + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 18-6-6 6-6"/></svg>'; };
  const V = new Function('t', 'setIcon', 'return class {' + src + '}')((x) => x, setIcon), v = new V();
  const head = document.querySelector('.gn-main-head'), split = document.querySelector('.gn-split');
  v._split = split; v.relayoutWalls = () => {}; document.querySelectorAll('.gn-more-pop').forEach((e) => e.remove());
  split.style.setProperty('--gn-shift', document.querySelector('.gn-tree').offsetWidth + 'px');
  head.insertAdjacentHTML('beforeend', '<div class="gn-head-acts">' + '<div class="gn-btn gn-head-btn"></div>'.repeat(3) + '</div>');
  v.addPaneBack(head); const b = head.querySelector('.gn-head-back'), ti = head.querySelector('.gn-bar-title-text'), rot = () => getComputedStyle(b.firstChild).transform;
  const r = { first: head.firstElementChild === b }; v.setPane('tree'); r.treeRot = rot(); r.peek = b.getBoundingClientRect().right;
  const hit = (el) => { const q = el.getBoundingClientRect(), h = document.elementFromPoint(q.left + 12, q.top + q.height / 2); return h && el.contains(h) ? h : null; };
  for (const [k, el] of [['back', b], ['title', ti]]) { v.setPane('cards'); const h = hit(el); r[k + 'Hit'] = !!h; if (h) h.dispatchEvent(new MouseEvent('click', { bubbles: true })); r[k + 'Pane'] = split.dataset.pane; }
  v.setPane('cards'); r.cardsRot = rot(); const q = b.getBoundingClientRect(), u = ti.getBoundingClientRect(); r.left = q.left; r.h = q.height; r.titleW = u.width; r.overlap = q.right > u.left + 1; return r; }"""

host = '\n'.join(pathlib.Path(p).read_text(encoding='utf-8') for p in A.host) if A.host else HOST
css = pathlib.Path(A.css or ROOT / 'styles.css').read_text(encoding='utf-8')
out = pathlib.Path(A.shots or tempfile.mkdtemp(prefix='gn-native-')); out.mkdir(parents=True, exist_ok=True)
fails = []
def check(ok, msg):
    print(('  ✓ ' if ok else '  ✗ ') + msg)
    if not ok: fails.append(msg)

with sync_playwright() as pw:
    b = getattr(pw, A.engine).launch()
    page = b.new_context(viewport={'width': VIEW_W, 'height': H}, device_scale_factor=2).new_page()
    def load(native):
        f = out / f'native-{int(native)}.html'; f.write_text(page_html(host, css, native), encoding='utf-8')
        page.goto('about:blank'); page.goto(f.as_uri()); return page.evaluate(MEASURE)
    m = load(True); print('  量測：', {k: round(v, 1) if isinstance(v, float) else v for k, v in m.items()})
    if A.shots:
        page.screenshot(path=str(out / 'tree.png'))
        page.evaluate("() => { const s = document.querySelector('.gn-split'); s.style.setProperty('--gn-shift', document.querySelector('.gn-tree').offsetWidth + 'px'); s.dataset.pane = 'cards'; }")
        page.screenshot(path=str(out / 'cards.png'))
    check(m['row'] >= HEADER_BOTTOM and m['head'] >= HEADER_BOTTOM, '原生介面：兩欄的第一列都在 vault 名稱下方')
    check(m['btnBottom'] <= H - STRIP and m['hit'], '原生介面：工具列按鈕在原生底部按鈕上方，而且點得到')
    check(m['lastRow'] <= m['btnTop'] and m['grid'] <= m['btnTop'], '原生介面：兩欄捲到底，最後一列都露得出來')
    check(m['cardLeft'] >= 16, '原生介面：卡片左右留白足夠')
    pops = page.evaluate(POPS, PLACE); print('  面板左右：', [(round(p[0]), round(p[1])) for p in pops])
    if A.shots: page.screenshot(path=str(out / 'pop.png'))
    check(len(pops) == 5 and all(p[0] >= 8 and p[1] <= W - 8 and p[2] >= 0 and p[3] <= 0 for p in pops), '原生介面：每顆按鈕的面板都整個露在側欄裡')
    k = page.evaluate(BACK, method('addPaneBack') + method('mkBarBtn') + method('setPane')); print('  返回鍵：', k)
    if A.shots:
        page.screenshot(path=str(out / 'back-cards.png'))
        page.evaluate("() => { document.querySelector('.gn-split').dataset.pane = 'tree'; }"); page.screenshot(path=str(out / 'back-tree.png'))
    check(k['first'] and k['left'] >= 0 and k['h'] >= 44 and not k['overlap'] and k['titleW'] >= 80, '「‹」在標題左邊、完整露出，不擠壓標題')
    check(k['backHit'] and k['titleHit'] and k['backPane'] == 'tree' and k['titlePane'] == 'tree', '按「‹」或標題都會回資料夾欄')
    check(k['cardsRot'] == 'none' and k['treeRot'].startswith('matrix(-1') and k['peek'] <= W, '停在資料夾欄時，露出的一角顯示「›」')
    n = load(False)
    check(abs((n['barBottom'] - n['btnBottom']) - 6) < 1 and n['hit'], '沒有原生介面：工具列維持原本的貼底版面')
    b.close()
raise SystemExit(1 if fails else 0)

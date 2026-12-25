"""連結卡裡的小圖示／頭像／App 圖示，不能被主題的「圖片一律滿寬」規則拉長（無頭瀏覽器）。

元素用 src/linkcard.js 裡真正的寫法建立；在閱讀模式與編輯模式的容器裡各量一次。
用法：python3 tests/linkcard-img.py [--host 主題.css …] [--css styles.css] [--js linkcard.js] [--shot 圖檔]
"""
import argparse, pathlib, re
from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument('--host', nargs='*'); ap.add_argument('--css'); ap.add_argument('--js'); ap.add_argument('--shot')
A = ap.parse_args()
ROOT = pathlib.Path(__file__).resolve().parent.parent
read = lambda p: pathlib.Path(p).read_text(encoding='utf-8')
# 節錄自 Cupertino 4.1.2 的寫法（只留與尺寸有關的）
SEL = 'img:not([width], .link-favicon, .emoji)'
HOST = ('img:not(.link-favicon) { border-radius: 12px }'
        f'body:not(.media-width-fit) .markdown-preview-sizer {SEL}, body:not(.media-width-fit) .cm-editor > .cm-scroller > .cm-sizer {SEL}'
        '{ width: 100%; padding: 0; max-height: 75vh; object-fit: contain; outline: 1px solid #ccc }')
js = read(A.js or ROOT / 'src/linkcard.js')
def func(name):
    i = js.find(f'function {name}('); return '' if i < 0 else js[i:js.index('\n}\n', i) + 3]
def block(var):   # 取出「const 變數 = createElement('img')」之後、設定 src 之前的幾行
    m = re.search(r"const %s = document\.createElement\('img'\);\n(?:(?!.*\.src =).*\n)*" % var, js); assert m, var; return m[0]
SRC = func('fixImgSize') + func('buildDomainRow') + 'function avatar() {' + block('av') + 'return av; }' + 'function icon() {' + block('iconImg') + 'return iconImg; }'

BUILD = """(src) => { const px = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="14" fill="#d6249f"/></svg>');
  const f = new Function('faviconUrl', 'setSvgEl', 'GLOBE_SVG', src + 'return { buildDomainRow, avatar, icon }')(() => px, () => {}, '');
  const div = (c, ...k) => { const e = document.createElement('div'); e.className = c; e.append(...k); return e; }, out = {};
  const im = (e) => { e.src = px; return e; };
  const cards = () => [div('lcp-card lcp-card--large', div('lcp-hero'), div('lcp-body', div('lcp-title', '@moom.cat'), div('lcp-desc', '說明文字'), f.buildDomainRow('instagram.com'))),
    div('lcp-card lcp-card--thread', div('lcp-thread-head', im(f.avatar()), div('lcp-thread-name', 'name'))),
    div('lcp-card lcp-card--canvas lcp-card--canvas-icon', div('lcp-icon-stage', im(f.icon())))];
  document.body.append(div('markdown-preview-sizer', ...cards()), div('cm-editor', div('cm-scroller', div('cm-sizer', ...cards()))));
  return Promise.all([...document.images].map((i) => i.decode())).then(() => [...document.images].map((i) => { const r = i.getBoundingClientRect(), s = getComputedStyle(i);
    return [i.className, Math.round(r.width), Math.round(r.height), s.borderTopLeftRadius, i.nextSibling && i.nextSibling.nodeType === 3 ? (() => { const g = document.createRange(); g.selectNode(i.nextSibling); const q = g.getBoundingClientRect(); return q.width > 20 && q.right <= i.parentElement.getBoundingClientRect().right + 1; })() : true]; })); }"""
WANT = {'lcp-favicon': (14, '3px'), 'lcp-thread-avatar': (28, '50%'), 'lcp-icon-img': (96, '18px')}
host = '\n'.join(map(read, A.host)) if A.host else HOST
with sync_playwright() as pw:
    b = pw.chromium.launch(); page = b.new_page(viewport={'width': 460, 'height': 900}, device_scale_factor=2)
    page.set_content('<!doctype html><body class="theme-light"></body>')
    page.add_style_tag(content=host); page.add_style_tag(content=read(A.css or ROOT / 'styles.css'))
    rows = page.evaluate(BUILD, SRC)
    if A.shot: page.locator('.lcp-card--large').first.screenshot(path=A.shot)
    b.close()
bad = 0
for i, (cls, w, h, rad, text) in enumerate(rows):
    size, r = WANT[cls]; ok = (w, h, rad) == (size, size, r) and text; bad += not ok
    print(('  ✓ ' if ok else '  ✗ ') + f"{'閱讀' if i < 3 else '編輯'} {cls}：{w}×{h}、圓角 {rad}、文字{'看得到' if text else '被擠掉'}（應為 {size}×{size}、{r}）")
raise SystemExit(1 if bad or len(rows) != 6 else 0)

'use strict';

/* ===== 設定頁 GallerySettingTab（2026-11-29 從 gallery.js 拆出）=====
   為什麼拆：gallery.js 單檔七千多行，設定頁是獨立的一頁 UI，改設定項的時候
   不必再在卡片牆的程式中間找它。清查過它的依賴：除了 obsidian 與 i18n，
   用到的全是建構子傳進來的 plugin（plugin.state、saveState()、refreshViews()、
   syncDrawerSkin()、thumbs.prune()、render…Settings()），沒有直接碰 gallery.js 模組層級的
   任何函式、常數或快取，所以可以乾淨地搬，不需要注入。
   這次是**純搬移**：下方「搬移區塊」與原本 gallery.js 裡的程式碼逐字相同，
   沒有改名、改邏輯或重新排版；只多了這段檔頭與最後的匯出。

   依賴從哪來：
     • obsidian 的 PluginSettingTab、Setting、Notice，i18n 的 t、setLang → 直接 require
       （與 gallery.js 拿到的是同一份模組：這裡 setLang() 切換語言，全外掛的 t() 都會跟著變）。
     • gallery.js 照舊 require 這支、在 onload 裡 addSettingTab，並在 module.exports 轉出
       GallerySettingTab（對外的匯出不變）。
   ⚠️ 之後若要在設定頁用到 gallery.js 的輔助函式或常數，比照 search.js／modals.js 加一個
      init() 由 gallery.js 注入；不要在這裡 require gallery.js（會循環依賴）。
      能經由 this.plugin 取得的，優先走 this.plugin。 */

const { PluginSettingTab, Setting, Notice } = require('obsidian');
const { t, setLang } = require('./i18n.js');

/* ─────────────── 以下為搬移區塊（與原 gallery.js 逐字相同） ─────────────── */

class GallerySettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  /* 小工具：一個功能分組的標題。
     2026-11-24 改用原生的 Setting.setHeading()（上架規範：設定頁不要自己 createEl('h2')）。
     原生標題列本身就是左對齊、正常字色、與上一組之間有分隔線，
     所以 gallery.css 原本那組 h2.gn-set-h 的覆寫規則已一併移除。
     說明文字改用 setDesc，跟其他設定項的說明同一種外觀。 */
  group(containerEl, title, desc) {
    const s = new Setting(containerEl).setName(title).setHeading();
    if (desc) s.setDesc(desc);
    return s;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('gn-settings');
    const st = this.plugin.state;
    const save = () => this.plugin.saveState();
    const reloadHint = () => new Notice(t('Takes effect after reloading the plugin (or restarting Obsidian)'), 5000);

    /* ══ 0. 語言 ══ */
    new Setting(containerEl).setName(t('Language'))
      .setDesc(t('Interface language. Auto follows the Obsidian language setting.'))
      .addDropdown((d) => {
        d.addOption('', t('Auto'));
        d.addOption('en', 'English');
        d.addOption('zh-TW', '繁體中文');
        d.setValue(st.lang || '');
        d.onChange((v) => { st.lang = v; setLang(v); save(); this.display(); this.plugin.refreshViews(); });
      });

    /* ══ 1. 卡片牆（核心，永遠啟用） ══ */
    this.group(containerEl, t('Card wall'));
    // 手機欄數設定已移入工具列「⋯ 更多」面板（2026-07-19）

    // 圖片卡版面已移入工具列「⋯ 更多」面板（2026-08-10）：
    // 它是「看的時候會想換」的東西，不是「設定一次就忘」的偏好，放在手邊比較合理。

    new Setting(containerEl)
      .setName(t('Auto card color from cover image'))
      .setDesc(t('Tints each card with the dominant color of its cover image. Cards you colored manually are left alone.'))
      .addToggle((tg) => tg.setValue(!!st.autoCardColor)
        .onChange((v) => { st.autoCardColor = v; save(); this.plugin.refreshViews(); }));

    new Setting(containerEl)
      .setName(t('Open notes without focusing the editor'))
      .setDesc(t('Notes opened from the gallery start unfocused, so a first-line image embed stays rendered instead of expanding to markdown. Click into the note to edit as usual.'))
      .addToggle((tg) => tg.setValue(st.openUnfocused !== false)
        .onChange((v) => { st.openUnfocused = v; save(); }));

    new Setting(containerEl)
      .setName(t('Match the mobile drawer to the gallery'))
      .setDesc(t('Mobile only. Paints the sidebar drawer with the gallery background and removes the blank strip above it, so the gallery blends into the drawer instead of sitting in it as a grey block. Only applies while the gallery is the active drawer tab; other tabs are untouched.'))
      .addToggle((tg) => tg.setValue(st.mobileDrawerSkin !== false)
        .onChange((v) => { st.mobileDrawerSkin = v; save(); this.plugin.syncDrawerSkin(); }));

    new Setting(containerEl)
      .setName(t('Image lightbox actions'))
      // 2026-11-24：說明改成與現況一致（找相似已移除；「在系統中顯示」只有桌機有），也不寫死 Finder
      .setDesc(t('Adds a floating action bar to the image lightbox Obsidian shows when you click an image: copy the image, and on desktop, reveal it in your system file manager. Turn this off if a future Obsidian update changes the lightbox and the bar misbehaves.'))
      .addToggle((tg) => tg.setValue(st.enableLightboxActions !== false)
        .onChange((v) => { st.enableLightboxActions = v; save(); }));

    new Setting(containerEl)
      .setName(t('Virtualized card wall'))
      .setDesc(t('In large folders, keeps only the cards near the viewport in the DOM and recycles the rest. Greatly reduces memory and scrolling lag. Turn off if you see layout jumps while scrolling.'))
      .addToggle((tg) => tg.setValue(st.virtualWall !== false)
        .onChange((v) => { st.virtualWall = v; save(); this.plugin.refreshViews(); }));

    new Setting(containerEl)
      .setName(t('Image thumbnails'))
      .setDesc(t('Large images are downscaled once and cached, so cards no longer decode full-resolution originals. This is what keeps big image folders from exhausting memory on mobile.'))
      .addButton((b) => b.setButtonText(t('Clear thumbnail cache')).onClick(async () => {
        const n = await this.plugin.thumbs.prune();
        new Notice(t('Removed {{n}} stale thumbnails', { n }));
      }));

    /* 卡片牆自動抓 og:image 的開關（2026-11-24，隱私）：預設開，維持既有行為。
       屬於共用設定（不在 statesync.js 的 LOCAL_KEYS），比照 enableLinkCards 跟著 data.json 同步到各裝置。
       切換後重畫：開啟時讓已在畫面上的卡片重新排抓取；關閉時已快取的圖照常顯示。 */
    new Setting(containerEl)
      .setName(t('Fetch link preview images for cards'))
      .setDesc(t('Notes without a cover that contain a web link (the frontmatter source, or the first http link in the body) download that page\'s preview image when their card scrolls into view. This contacts the linked website. Turn off to keep the card wall offline; images already cached still show.'))
      .addToggle((tg) => tg.setValue(st.fetchLinkPreviewImages !== false)
        .onChange((v) => { st.fetchLinkPreviewImages = v; save(); this.plugin.refreshViews(); }));

    /* ══ 2. 圖片預覽 ══ */
    this.group(containerEl, t('Image peek'), t('Canvas has no built-in image viewer, so this fills that gap: double-click an image or press Space. Matches the look of the lightbox Obsidian shows in notes. Notes themselves are left to Obsidian.'));
    new Setting(containerEl)
      .setName(t('Enable image peek (Canvas)'))
      // 即時生效（handler 每次都讀這個開關，模組本身一律啟動）→ 不再提示重載
      .addToggle((tg) => tg.setValue(st.enablePeek !== false)
        .onChange((v) => { st.enablePeek = v; save(); this.display(); }));
    if (st.enablePeek !== false && this.plugin.renderPeekSettings) {
      this.plugin.renderPeekSettings(containerEl, this.plugin);
    }

    /* ══ 3. 連結卡片 ══ */
    this.group(containerEl, t('Link cards'), t('Bare URLs on their own line become rich preview cards (reading mode / Live Preview / Canvas).'));
    new Setting(containerEl)
      .setName(t('Enable link cards'))
      .addToggle((tg) => tg.setValue(st.enableLinkCards !== false)
        .onChange((v) => { st.enableLinkCards = v; save(); reloadHint(); this.display(); }));
    if (st.enableLinkCards !== false && this.plugin.renderLinkCardSettings) {
      this.plugin.renderLinkCardSettings(containerEl, this.plugin);
    }

    /* ══ 3.5 淨化連結 ══ */
    this.group(containerEl, t('Clean links'),
      t('Adds a right-click item in the editor that strips tracking parameters (utm_*, xmt, slof, fbclid, gclid…) from URLs. Everything else in the query string is kept.'));
    new Setting(containerEl)
      .setName(t('Enable clean links'))
      .addToggle((tg) => tg.setValue(st.enableCleanLink !== false)
        .onChange((v) => { st.enableCleanLink = v; save(); this.display(); }));
    if (st.enableCleanLink !== false && this.plugin.renderCleanLinkSettings) {
      this.plugin.renderCleanLinkSettings(containerEl, this.plugin);
    }
  }
}


/* ─────────────── 搬移區塊結束 ─────────────── */

module.exports = { GallerySettingTab };

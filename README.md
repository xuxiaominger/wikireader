# WikiReader

维基百科（Vector 2022）风格、**单篇连续滚动（不翻页）**的离线 EPUB 阅读器。
把一本 EPUB 转成一篇文章：从封面一路滚到最后一章，Chrome / Android 断网也能读完。

- **网页版** `dist/wikireader-app.html`：单文件离线转换器 + 阅读器。Chrome 打开，选 `.epub`，浏览器内转换并显示，再保存为一个离线 HTML。
- **Calibre 转换器** `calibre_convert.py` / `calibre_server.py`：桌面级转换（本仓库三本成品书就是它转的）；支持嵌套目录、无片段 NCX 的杂志型 EPUB（The New Yorker）、封面、插图、表格与深浅主题。
- **Android APK**：WebView 壳 + 同一套单文件应用，内置三本书；可打开手机里的任意 EPUB 并导出离线 HTML 到「下载/WikiReader」。

## 截图（Android 16 真机）

| 首页（内置书单） | The New Yorker | 目录抽屉 |
|---|---|---|
| ![Welcome](docs/screenshots/phone-welcome.jpg) | ![The New Yorker](docs/screenshots/phone-new-yorker.jpg) | ![Contents](docs/screenshots/phone-toc.jpg) |

| 转换完成 / 保存离线 HTML | 阅读正文 |
|---|---|
| ![Saved](docs/screenshots/phone-saved.jpg) | ![Reading](docs/screenshots/phone-reading.jpg) |

## 下载

| 文件 | 说明 |
|---|---|
| [**WikiReader-1.1.1.apk**](https://github.com/xuxiaominger/wikireader/releases/download/v1.1.1/WikiReader-1.1.1.apk)（7.2 MB） | Android App（Android 7.0+，minSdk 24）；内置 New Yorker 2026-12-21、Alice、論語 + 离线转换器，支持高亮/读书笔记 |
| [new-yorker-2026-12-21-wikireader-offline.html](dist/new-yorker-2026-12-21-wikireader-offline.html)（9.2 MB） | The New Yorker 2026-12-21：33 章 / 45 张插图，单文件离线 |
| [alice-wikireader-offline.html](dist/alice-wikireader-offline.html) | Alice's Adventures in Wonderland：12 章 |
| [lunyu-calibre-wikireader.html](dist/lunyu-calibre-wikireader.html) | 論語：20 章（學而第一 … 堯曰第二十） |
| [wikireader-app.html](dist/wikireader-app.html) | 空白转换器/阅读器：打开任意 EPUB，浏览器内离线转换为维基风格长文 |

APK SHA-256：`170bc3c421831fb141840d6fcf8f4ee76883b5afefef19c4ac5a051ab04739d0`

## Android App 怎么用

1. 手机浏览器打开 [Release 页](https://github.com/xuxiaominger/wikireader/releases/tag/v1.1.1)，下载 `WikiReader-1.1.1.apk`；已装过 1.0.x 可直接覆盖升级（同一签名）。
   允许「安装未知来源应用」后安装（小米等机型需在弹窗点「继续安装」）。
2. 打开 App，首页直接列出三本内置书：**The New Yorker · 2026-12-21**、**Alice's Adventures in Wonderland**、**論語**，点开即读。
3. 点 **📂 Choose an EPUB → convert & read** 从手机文件管理器选一本 `.epub`（系统 `ACTION_OPEN_DOCUMENT`），
   在 WebView 内用 JSZip + DOMParser 离线转换，出现 **Converted offline** 横幅后即可阅读。
4. 转换后点 **Save offline HTML**，文件保存到手机公共目录 `Download/WikiReader/<书名>-wikireader-offline.html`
   （Android 10+ 走 MediaStore，不需存储权限）；之后用 Chrome 打开这个单文件也能读。
5. 在文件管理器里对 `.epub` 选「用 WikiReader 打开」，App 会拷贝到私有目录并直接打开。
6. 返回键：有浏览历史则后退，否则再按一次退出。

界面特性：顶部 WIKI**READER** 字标 + 搜索框 + Contents/Library/Light-Dark；第二行固定 Article/Talk/Edit/View history/Bookmark；
三栏布局（左侧自动编号 Contents + Tools、中间文章区、右侧 Appearance：Text/Width/Color）；文章区有大号衬线标题、
`From Wikipedia, the free encyclopedia` 副标题、仿 infobox 的封面信息框；手机端折叠为单栏（汉堡菜单展开目录抽屉）。
支持目录滚动高亮、全书搜索、阅读进度记忆、打印/存 PDF、深浅主题、字号与页宽调节。

## 黄色高亮 · 读书笔记 · Obsidian Web Card

1. 在正文里**选中一段文字**，浮出工具条：**🟨 高亮** 或 **📝 写笔记**（高亮 + 立刻写笔记）。也可以跨段选。
   **Mac 快捷方式：按住 ⌘ Cmd 用鼠标拖选正文，松开鼠标即自动黄色高亮**（不弹工具条、不打断阅读；Windows/Linux 用 Ctrl 拖选）；点已有高亮仍会打开笔记。
2. 点击已高亮的黄色文字 → 打开**读书笔记抽屉**（右上角 **Notes**，手机右下角 📝 按钮，或 Tools → Reading notes & highlights）：
   按章节列出每处高亮（原文摘录）、你的笔记、日期；可编辑、删除、点击摘录跳回正文。
3. 笔记保存在浏览器 localStorage（按书分开，换书不串）；**Download self-contained HTML / Save offline HTML** 会把笔记与高亮一起写进离线 HTML
   （`<script id="embedded-notes">`），换电脑/发给别人重开仍然在。
4. 抽屉底部 **导出 Web Card Markdown**（或 Tools → Export notes as Markdown）→ 下载 `书名-wikireader-notes.md`，可直接拖进 Obsidian。
   格式与 [obsidian-web-card](https://github.com/xuxiaominger/obsidian-web-card) 插件的 **callout** 卡片一致：
   `> [!quote]+ 书名`、`> 原文摘录`、`> **笔记：** …`、`> — *来源：…* · 日期`，带 YAML frontmatter，按章分组。
   可在抽屉顶部填「来源链接」（如 Gutenberg / 出版社页面），会写进 `source:` 和来源行；留空则来源写书名。
   还有 **复制 Markdown** 按钮。
5. **Chrome / Edge 内置网页翻译兼容**：直接右键「翻译成中文」即可，不必关闭翻译再记笔记。
   - 高亮锚定在「段落块 + 原文片段」上（`data-wr-u` 叶块 + 原文/译文双份文本），Chrome 翻译替换文本节点后，`<mark>` 保留、高亮跟着译文走；
     笔记、抽屉、工具条全部 `translate="no"`，**你的笔记永远不会被浏览器翻译**。
   - 翻译**之前**做的高亮：翻译后仍高亮对应译文（实测 Alice 12 章：`White Rabbit with pink eyes` → 「粉眼睛的白兔」）；
   - 翻译**之后**选中译文做的高亮：会按句子对齐映射回原文片段保存；刷新后 Chrome 再翻译，高亮仍落在同一处译文；
   - 导出 Markdown 的摘录用**原文**（不因翻译变成中文），译文以「译文：…」小字显示在笔记卡片里；
   - 从已翻译页面导出 HTML 时用启动时的原始快照重建：不会把 Google 翻译注入的 `<font>`/`<link>`/tooltip 写进文件，仍是干净的原文。

## 在 Mac / Windows 上用 Chrome

1. 打开 `dist/wikireader-app.html`（或任意一本 `dist/*-wikireader-offline.html`）。
2. 点 **Choose an EPUB → convert & read**，选文件（也支持拖拽 / 粘贴）。
3. 点 **Save offline HTML** 导出单个自包含 HTML；断网双击即可从头读到尾。

### Mac 端服务（Calibre 网页转换）

```bash
cd wiki-reader
./start-calibre-server.command          # 或双击 Finder 里的 start-calibre-server.command
# 本机：http://127.0.0.1:8788/   手机同 Wi-Fi：http://<Mac 局域网 IP>:8788/
```

- 启动脚本会在 `/Users/<你>/.pyenv/versions/*/bin/python3`、PATH 里的 python3、项目 `.venv` 中找**已装 beautifulsoup4 + lxml** 的解释器；
  都找不到会自动建 `.venv` 并 `pip install beautifulsoup4 lxml`（只有这一步需要网络）。
- 之所以必须这样：**Finder 双击 `.command` 时 PATH 只有 `/usr/bin:/bin`**，系统 Python 3.9 没有 bs4，旧脚本 `exec python3 calibre_server.py`
  会直接 `ModuleNotFoundError: No module named 'bs4'` 退出——这就是「Mac 端不能用了」。
- 已安装 LaunchAgent（`~/Library/LaunchAgents/local.wikireader.calibre-server.plist`）：开机自动启动，退出/崩溃会自动拉起，日志在
  `~/Library/Logs/WikiReader/launchd.{out,err}.log`。手动查看：`launchctl print gui/$(id -u)/local.wikireader.calibre-server`。
- 手动重启：`launchctl kickstart -k gui/$(id -u)/local.wikireader.calibre-server`。
- 如果 8788 上的旧服务是自己手动启动的（不是 launchd 管的），新脚本会自动 `lsof` 找到占用者并停掉再启动。

### Calibre 高保真转换（桌面，可选）

```bash
python3 calibre_convert.py book.epub dist/book-offline.html     # 需要 calibre（ebook-convert）+ beautifulsoup4
python3 calibre_server.py                                      # 本地网页 UI：http://127.0.0.1:8788
```
流程：`ebook-convert book.epub book.htmlz --debug-pipeline debug` → 读取 HTMLZ + processed/toc.ncx →
按目录切成章节（支持嵌套锚点；支持只指向文件、无 `#fragment` 的杂志型 NCX；无目录时回退到 `Chapter/第X章/學而第一` 启发式；
保留封面/版权页/目录）→ 把 Calibre CSS 限定在 `.calibre-body` 并中和其绝对黑白颜色 → 图片内联为 data URL → 嵌入阅读器单文件壳。
上传/路径表单会先用 `validate_epub()` 检查，遇到 503 错误页这类「假 EPUB」会明确提示重新下载。

## 构建

```bash
python3 build.py                                   # 由 index.html + src/ + vendor/ 生成 dist/wikireader-app.html
python3 calibre_convert.py samples/pg11-images.epub dist/alice-wikireader-offline.html
cd android && ANDROID_SDK_ROOT=~/android-sdk ./make-apk.sh   # 需要 build-tools 36、platform android-36、JDK 17+
```
`android/` 是完整的 Java WebView 壳（`MainActivity.java`、manifest、图标、`make-apk.sh`：aapt2 → javac → d8 → zipalign → apksigner，不需要 Gradle）。
Android 端用私有虚拟源 `https://wikireader.local/` 从 APK `assets/www/` 提供页面（`shouldInterceptRequest`），
因此 `fetch`/IndexedDB/`<input type=file>` 都按安全站点行为工作；非本地请求一律拦截，App 运行时不联网。

## 目录结构

```
wiki-reader/
├── index.html, build.py          # 阅读器壳源码；build.py 内联 CSS/JS/JSZip/图标
├── src/reader.css, reader.js     # Vector 2022 皮肤 + EPUB/Calibre 书籍逻辑 + Android 保存桥接 + incoming EPUB
├── vendor/jszip.min.js           # JSZip 3.10.1
├── calibre_convert.py            # Calibre HTMLZ → WikiReader 单文件 HTML
├── calibre_server.py             # 本地转换网页服务
├── samples/pg11-images.epub      # 公有领域样书
├── dist/                         # 成品单文件 HTML 与 Android APK
├── docs/screenshots/             # 真机截图
└── android/                      # Android WebView 壳 + make-apk.sh
```

## 已验证

- 真实 Chrome（`channel=chrome`，断网上下文 `offline=true`，`file://`），桌面 1600×1000 与手机 390×844：
  - The New Yorker 2026-12-21：33 章 / 33 条目录 / 45 张图 / 0 页面错误 / 0 非本地请求，连续滚动 168,907px 可滚到底，目录跳转正确。
  - Alice 12 章、論語 20 章；转换器打开 `pg11-images.epub` → 14 章 2 图，保存单文件后离线重开仍为 14 章。
  - 修复无片段 NCX 后：撒旦探戈 1→18 章、塔罗 1→3 章、顾准笔记 1→121 章。
- Android 真机（小米 24069RA21C，Android 16）：安装成功；内置 New Yorker 33 章正常；文件选择器转换 Alice 14 章、
  《左传》38 章正常；`Save offline HTML` 实际写出 `Download/WikiReader/Alice's Adventures in Wonderland-wikireader-offline.html`
  （690,627 字节），拉回后在断网 Chrome 中重开为 14 章，0 错误。
- `apksigner verify`：v2/v3 通过；`aapt2 dump badging`：`org.wikireader.app`、minSdk 24、label WikiReader。

## 更新记录

### 2026-12-30 — Mac 端修复（启动 + 导出图片）

- `start-calibre-server.command` 重写：Finder 双击时 PATH 只有 `/usr/bin:/bin`，旧脚本会用到没有 `bs4/lxml` 的系统 Python 3.9 而直接报
  `ModuleNotFoundError: No module named 'bs4'`。新脚本按 `.venv` → pyenv → PATH python3 的顺序找装了依赖的解释器，都没有就自动建 `.venv` 并安装；
  会先停掉占用 8788 的旧实例，等端口监听后再退出并把日志写到 `~/Library/Logs/WikiReader/server.log`。
- 新增 LaunchAgent `~/Library/LaunchAgents/local.wikireader.calibre-server.plist`：开机自启、崩溃自动拉起（`launchctl kickstart -k gui/$(id -u)/local.wikireader.calibre-server` 可手动重启）。
- `src/reader.js` 修了三个导出问题：
  1. `wikiimg:` 导出正则的字符类里把空白转义 `\s` 误写成了「反斜杠 + 反斜杠 + s」，结果字符类变成了「反斜杠 或 字母 s」，任何含 `s` 的图片路径（如 `images%2FMap_1.jpg`）都在 `s` 处被截断；
     改成单个反斜杠的 `\s` 后路径完整。
  2. 懒加载的图片若从未滚动到视口，`imageData` 缓存为空；导出前现在会用 `imageDataUrl()` 把全书中所有被引用的图片读成 data URL。
  3. XHTML 解析得到的 `tagName` 是小写（`img`/`li`），比较统一用 `String(tagName).toUpperCase()`。
- 实测：用户导出的《The Narrow Corridor》（56 章 / 187 目录项）原本 50 张图里 49 张 `src` 为空；修复后重新导出 48.3 MB，
  断网 Chrome 中 51 张图（含封面）全部 `naturalWidth > 0`、0 页面错误、0 非本地请求。已替换 `~/Downloads/The Narrow Corridor-wikireader-offline.html`。
- 内置三本离线书与 Android APK 均已用新阅读器壳重建；Android 版本升至 **1.0.1**（versionCode 2，同签名可直接覆盖 1.0.0）。

### 2027-01-01 — 1.1.1：⌘ Cmd 拖选自动高亮

- 在正文里按住 **⌘ Cmd** 用鼠标拖选，松开鼠标立即变黄色高亮（跨段也行；在正文外松开也算）。不再需要先松手再点工具条。
- 普通拖选仍只弹工具条（🟨 高亮 / 📝 写笔记）；⌘+点击已有高亮照旧打开笔记；重复拖选已有高亮不会产生重复条目。
- 翻译后同样有效（沿用原文/译文双锚点）。三本离线书、app 与 APK 重建为 **1.1.1**（versionCode 4）。

### 2027-01-01 — 1.1.0：黄色高亮、读书笔记、Obsidian Web Card、翻译兼容

- 新增划词工具条（🟨 高亮 / 📝 写笔记）、黄色 `<mark>` 高亮、读书笔记抽屉（写/编辑/删除/跳转）、Notes 计数徽章、手机悬浮按钮。
- 笔记按书存 localStorage，并随离线 HTML 导出内嵌（`embedded-notes`）；从 app 里新开 EPUB 的书同样支持。
- 新增 Obsidian Web Card Markdown 导出（callout 格式，与 obsidian-web-card 插件生成的一致），支持来源链接、复制 Markdown。
- Chrome 内置翻译兼容：`data-wr-u` 块锚点 + 原文/译文双份文本 + 句子对齐映射；笔记/UI `translate="no"`；导出用启动快照，清除翻译注入节点。
- 三本离线书与 APK 重建；Android 1.1.0（versionCode 3，同签名可覆盖安装）。`dist/alice-calibre-wikireader.html` 与 1.0.1 APK 已移除（Alice 以 `alice-wikireader-offline.html` 为准）。

## 说明与限制

- 界面是对 Wikipedia Vector 2022 外观的**仿制实现**，不是 Wikipedia 官方代码；地球图标为 Wikipedia 公开站点素材，仅作演示。
- 支持 EPUB 2（OPF + NCX）与 EPUB 3（Nav）目录；加密/DRM EPUB 不支持。
- App 内转换完全在 WebView 本地完成（JSZip + DOMParser + Blob），不依赖 Python/Node/Calibre 服务；Calibre 脚本是可选的更高保真路径。
- 全书为单篇连续滚动，目录只是章节锚点导航，不会把书拆成多页。
- Android 签名使用仓库内 `android/keystore/wikireader.keystore`（演示用密钥，口令见 `android/make-apk.sh`）；换签名版本需先卸载旧版。

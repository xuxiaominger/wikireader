# WikiReader — 维基百科风格的离线 EPUB 阅读器（Calibre 离线转换）

参考 Wikipedia Vector 2022 皮肤（深色模式、衬线正文、蓝色链接、顶部固定标签栏、左侧目录、右侧 Appearance 面板），
**转换引擎采用开源 Calibre（GPL-3.0）的 `ebook-convert`**，把 EPUB 解析/规整后，再套上维基百科风格的连续长文皮肤。
纯本地运行、全程离线；转换结果是一个 HTML 文件，手机或电脑用 Chrome 断网也能从头读到尾，不翻页。

## 为什么换 Calibre 引擎

之前纯浏览器 JS 解析方案在部分手机浏览器/内置 WebView 里 `<input type=file>` 被禁用或预览器不执行脚本，表现为
「Choose an EPUB」点不开。现在改用本机 Calibre 引擎 + 本地网页表单，浏览器只负责提交表单与展示结果，兼容性更好，
也能处理更复杂的 EPUB（嵌套目录、Calibre 规整后的样式、SVG 封面、多图插图等）。

## 三种用法

### A. 本地网页转换（推荐，Mac 上用浏览器；手机同 Wi-Fi 也可访问）
```bash
cd wiki-reader
python3 calibre_server.py            # 默认 http://127.0.0.1:8788，自动打开 Chrome
# 手机同 Wi-Fi 打开： http://192.168.1.78:8788  （终端会打印实际地址）
```
页面提供：
1. **选择 EPUB 文件** → 「开始转换（Calibre）」→ 结果页 →「在浏览器中打开阅读」/「下载离线 HTML」；
2. **直接填 Mac 上的文件路径**（适合浏览器无法弹文件选择器的环境；Finder 右键「拷贝为路径名称」粘贴）；
3. **示例书演示**（《爱丽丝梦游仙境》）。

### B. 命令行（Calibre + 后处理器）
```bash
python3 calibre_convert.py 你的书.epub dist/你的书-offline.html
# 可选：--chapter-xpath "//*[name()='h2']"  --keep-work
```
流程：`ebook-convert book.epub book.htmlz --debug-pipeline debug`（Calibre）→ 读取 HTMLZ 与 processed/toc.ncx →
按目录锚点切成章节（支持嵌套锚点；无目录时回退到 `Chapter/第X章/學而第一` 等启发式）→ 作用域化 Calibre CSS、中和其绝对黑白颜色 →
图片内联为 data URL → 嵌入 WikiReader 单文件壳。

### C. 直接打开已转换好的离线书
- `dist/alice-wikireader-offline.html`：《爱丽丝梦游仙境》Calibre 转换版（12 章，含封面）
- `dist/lunyu-calibre-wikireader.html`：《論語》Calibre 转换版（20 章：學而第一 … 堯曰第二十）
- `dist/new-yorker-2026-12-21-wikireader-offline.html`：《The New Yorker》2026-12-21 期，Calibre 转换版（33 章：目录 + 9 个栏目 + 23 篇文章，45 张插图）
- `android/`：Android 壳工程（WebView + 本地文件桥接），可用 `android/make-apk.sh` 重新构建 APK
- `dist/wikireader-app.html`：旧的纯浏览器版壳（保留，可打开任意 EPUB；遇到点不开的环境请用 A/B）

## 核心需求对应

1. **完全按照维基百科的样式设计**
   - 深色皮肤取自截图：`#101418` 背景、`#eaecf0` 文字、`#6e9ef7` 链接、衬线标题（Linux Libertine/Georgia 回退）。
   - 顶栏：汉堡菜单 + WIKI**READER** 字标（真实 Wikipedia 地球 PNG，已内联为 data URL）+ 搜索框与 Search 按钮 + Contents / Library / Light-Dark。
   - 第二行固定标签栏：Article · Talk · Edit · View history · Bookmark。
   - 三栏布局：左侧 **Contents** 目录（自动编号 1、2、3…，滚动高亮当前章节）+ Tools；中间文章区；右侧 **Appearance** 面板（Text: Small/Standard/Large、Width: Standard/Wide、Color: Light/Dark，单选圆点样式与截图一致）。
   - 文章区：大号衬线标题、`From Wikipedia, the free encyclopedia` 副标题、`Article Talk` / `Read Edit View history Tools` 标签、右侧浮动**信息框**（书名、封面、作者、语言、出版社、章节数，仿 Wikipedia infobox）、正文为衬线体、蓝色内链/外链、表格带边框、图片居中带图注。
   - 响应式：≤1220px 隐藏右侧面板，≤900px 折叠为单栏（汉堡按钮展开目录抽屉，主题切换移到顶栏）。
2. **一本书在 Chrome 中离线打开、完整读完、不用翻页**
   - 所有资源内联进**单个 HTML**：CSS、JSZip、reader.js、图标全部内嵌；书内图片导出时转成 `data:` URL。
   - 全书章节合并为**一篇连续滚动的「维基条目」**，章节之间用横线分隔，没有分页/翻页控件；从封面一路滚到最后一章（实测《爱丽丝》文档高 49881px，可滚到底部）。
   - 在断网上下文（Playwright `offline=true`）下用真实 Chrome 验证：加载、14 章、2 张图、目录跳转、全书滚动到底、搜索、主题切换全部正常，**无任何非 file: 网络请求**。
   - 顶部「Download self-contained HTML」可把**任意**已打开的 EPUB 导出为同款单文件离线 HTML（含所有章节与图片）。
   - 还支持：把 `.epub` 拖到页面、粘贴、或从 Library（IndexedDB 本地书库）重新打开；阅读进度自动记忆。

## 目录结构

```
wiki-reader/
├── index.html                 # 开发版页面（外链 css/js）
├── src/reader.css             # Vector 2022 风格皮肤（含深/浅色、响应式、打印样式）
├── src/reader.js              # EPUB 解析(JSZip+OPF/NCX/Nav)、渲染、目录、搜索、主题、导出
├── vendor/jszip.min.js        # JSZip 3.10.1（本地）
├── assets-wiki-globe.png      # Wikipedia 地球标（100×100）
├── build.py                   # 把 css/jszip/reader.js/图标内联成 dist/wikireader-app.html
├── dist/
│   ├── wikireader-app.html            # 空白单文件阅读器（打开任意 EPUB）
│   └── alice-wikireader-offline.html  # 内嵌整本《爱丽丝》的单文件离线书
├── samples/pg11-images.epub   # 公有领域样书（Project Gutenberg #11）
└── shots/                     # 验证截图
```

## 常用操作

- **离线转换任意 EPUB**：双击 `dist/wikireader-app.html` → Choose an EPUB → 选文件 → 点「Save offline HTML」得到单文件离线书。
- **生成离线单文件书**：打开书后点左侧 Tools 里的 `Download self-contained HTML`，Chrome 会下载 `<书名>-wikireader-offline.html`，之后双击该文件即可离线阅读。
- **搜索**：顶栏搜索框实时检索全书正文，点结果跳转。
- **目录**：左侧 Contents 或顶栏 Contents 浮层；点章节平滑滚动并高亮。
- **主题**：右侧 Appearance 的 Light/Dark，或顶栏 Light/Dark 链接，或按 `t`。
- **打印/存 PDF**：Tools → Print / Save as PDF（打印样式隐藏界面，只留正文）。
- **重建**：`python3 build.py`（仅用标准库）。

## 验证摘要

### 2026-12-25 修复：无片段 NCX 的杂志型 EPUB（The New Yorker）

- **根因 1**：Calibre 的 HTMLZ 会把原始 id 统一改名为 `calibre_link-N`，但 processed/toc.ncx 里的 `#fragment`
  仍是原 EPUB 的 id（如 `pgepubid00003`），导致原有「按片段找锚点」逻辑一个都匹配不到。
- **根因 2**：The New Yorker 这类由 calibre 生成的杂志 EPUB，其 NCX 只指向 `.html` 文件、不带 `#fragment`；
  Calibre 又把整个 spine 合并成 `index.html` 中按顺序排列的 33 个顶层块，旧逻辑直接退化成「整本 1 章」。
- **修复**：`calibre_convert.py` 新增 `file_toc_entries()` —— 用「顶层块位置 = spine 文件顺序」做定位，
  依次尝试：块内/前块的同文标题 → 正文目录里指向该块的 `<a>` 链接目标 → 块内同文段落 → 块首；
  并过滤首条「书名 = 整期标题」的根目录项。同时保留首个目录锚点之前的内容（封面、版权页、目录，标记为
  `Contents` / `Front Matter`），Gutenberg 的版权样板仍会跳过。
- **新增校验**：`validate_epub()` 在 CLI / 网页上传 / 路径表单三处提前识别「不是 ZIP 的 .epub」，给出明确提示
  （例如下载到 503 错误页时提示重新下载），不再把 Calibre 的整段堆栈抛给用户。
- **顺带修复**：`src/reader.js` 的 `renderToc()` 在目录层级由深变浅时可能死循环，改为先建树再渲染。

验证（真实 Chrome，断网上下文 `offline=true` + `file://`）：


| 书 | 修复前章节 | 修复后章节 | 说明 |
|---|---|---|---|
| The New Yorker 2026-12-21 | 1 | 33 | 3 级目录（栏目 → 文章），168907px 连续长文，可滚到底 |
| 撒旦探戈 | 2 | 18 | 19 条 NCX 里有 17 条不带片段 |
| 塔罗读牌21式 | 1 | 3 | NCX 只指向文件 |
| 顾准历史笔记 | 1 | 121 | 120 条 NCX 全部不带片段，保留封面/版权/目录 |
| 爱丽丝 | 12 | 12 | 无回归 |
| 論語 | 20 | 20 | 无回归 |
| Frankenstein | 4 | 4 | 无回归（仅识别 `Letter n` 的旧限制仍在） |
| Peter Rabbit | 1 | 1 | 无回归 |

New Yorker 离线书实测：33 章 / 33 条目录 / 45 张图 / 0 页面错误 / 0 非本地请求，滚到文档底部为 True，
点「The Life and Death of a Nonprofit Pharmacy」正确跳到该章（top≈112px）。截图见
`shots/40-new-yorker-top.png`、`shots/41-new-yorker-article.png`、`shots/42-new-yorker-toc.png`、`shots/43-new-yorker-jump.png`。

本期原始下载文件（`~/Downloads/new_yorker.2026.12.21.epub`）其实是 470 字节的
`503 Backend.max_conn reached` HTML 页面；已重新从
`https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/master/02_new_yorker/2026.12.21/new_yorker.2026.12.21.epub`
取回完整 6.3 MB EPUB 并替换，原错误页保留为 `.epub.broken-503.html`。

### 原有验证记录

- Chrome（Playwright `channel=chrome`，headless）+ `file://` 打开 `dist/wikireader-app.html`：
  加载样书 → 14 章 / 16 目录项 / 2 图；目录点击滚动正确；搜索 `rabbit` 命中 14 条；导出单文件。
- 离线上下文打开 `dist/alice-wikireader-offline.html`：`non-file requests: []`、`page errors: []`、`reached bottom: True`、搜索 `queen` 13 条。
- 第二本书 `Frankenstein`（31 章）解析成功，刷新页面后从 IndexedDB 书库自动恢复上次打开的书。
- 截图见 `shots/`：`01-welcome.png`、`02-book-top.png`、`03-book-scrolled.png`、`07-offline-light.png`、`08-mobile.png`、`09-chapter1.png`、`10-second-book.png`。

## 文件选择入口说明

- 所有「选择 EPUB」入口（首页大按钮、左侧 Tools → Open EPUB…、转换完成横幅里的 Convert another EPUB）都是**原生 `<label><input type="file" accept=".epub">`**，由浏览器直接弹出文件选择器，不再依赖脚本调用 `input.click()`——因此在部分手机浏览器/内置 WebView 里也能正常使用。
- 选完文件即在本机解析并渲染，出现「Converted offline」横幅；点「Save offline HTML」保存单文件离线版。

## 说明与限制

- 界面是对 Wikipedia Vector 2022 外观的**仿制实现**，不是 Wikipedia 官方代码；地球图标为 Wikipedia 公开站点素材，仅作演示。
- 支持 EPUB 2（OPF + NCX）与 EPUB 3（Nav）目录；加密/DRM EPUB 不支持。
- 离线转换完全在浏览器端（JSZip + DOMParser + Blob）完成，不需要 Python/Node 服务；`build.py` 只是开发者重新打包单文件应用时用。
- 手机端保存行为取决于浏览器：Android Chrome 会直接下载到「下载」；若 iOS 浏览器只在新标签预览，可长按/分享保存为文件后再打开。
- 排版：EPUB 自带 CSS 不加载，统一由维基风格样式接管（保证视觉一致）；SVG 内嵌图片、脚注链接、表格、跨章内链已处理。
- 全书为单篇连续滚动，目录只是章节锚点导航，不会把书拆成多页。

## Android APK（WikiReader）

`android/` 是同一个阅读器的 Android 壳：WebView 里加载的就是本仓库的
`dist/wikireader-app.html`（离线转换器 + 阅读器）和三本内置离线书，所有资源都放在
APK 的 `assets/www/` 里，**运行时不联网**。

- **阅读**：启动即显示内置书单（The New Yorker 2026-12-21 / Alice / 論語），点开即可；
  也可点「Choose an EPUB」从手机文件管理器选 `.epub`（`ACTION_OPEN_DOCUMENT`）。
- **转换**：APK 内的 `index.html` 就是 `dist/wikireader-app.html`，浏览器端 JSZip 解析 EPUB，
  不依赖 Calibre 服务；转换后在手机上点「Save offline HTML」即可导出单文件。
- **保存**：`reader.js` 检测到 `window.WikiReaderAndroid` 桥接时，把离线 HTML 以 base64
  分块传给原生层，写入公共 `Downloads/WikiReader/<书名>-wikireader-offline.html`
  （Android 10+ 用 MediaStore，10 以下写 App 专属下载目录；不需要存储权限）。
- **打开方式**：在文件管理器里选「用 WikiReader 打开」一个 `.epub`，App 会把它拷贝成
  `incoming.epub` 并在阅读器中打开。
- **返回键**：有历史则后退，否则双击退出。
- **最小系统**：Android 7.0（API 24）及以上。

构建（需要 Android SDK build-tools 36 + `platforms/android-36` + JDK 17+，不需要 Gradle）：

```bash
cd wiki-reader/android
ANDROID_SDK_ROOT=~/android-sdk ./make-apk.sh
# 产物：android/build/WikiReader-1.0.0.apk
```

签名用仓库内 `android/keystore/wikireader.keystore`（仅用于本项目分发，口令见 `make-apk.sh`）。
> 如果手机上装过别的签名版本的 WikiReader，需要先卸载旧版；首次安装本 APK 没有此问题。

已验证：`aapt2 dump badging`（包名 `org.wikireader.app`、minSdk 24、label WikiReader）、
`apksigner verify`（v2/v3 通过）、用 Chrome + 注入 `window.WikiReaderAndroid` 桩验证
「打开 EPUB → 33 章/14 章渲染 → Save offline HTML 经桥接分块写出并重新离线打开」，
以及手机 390×844 视口下转换器首页无横向溢出（`shots/50-apk-welcome.png`）。

### 真机验证（小米 24069RA21C，Android 16，USB 安装）

- `adb install -r dist/WikiReader-1.0.0.apk` 安装成功（需在手机上点进 MIUI 的「USB 安装提示 → 继续安装」）。
- 启动 App：显示内置书单（The New Yorker 2026-12-21 / Alice / 論語），`assets/www/index.html` 经
  `https://wikireader.local/` 虚拟源加载，0 个外网请求。
- 点「The New Yorker」→ 33 章、封面与信息框正常；点「Choose an EPUB」→ 系统「安全访问」文件选择器 →
  选 `pg11-images.epub` → 14 章、Converted offline 横幅出现；「Convert another EPUB」再次选书
  （《左传》）→ 38 章、1.2 MB，正文正常渲染。
- 点「Save offline HTML」→ 弹出保存成功提示；`adb shell ls /sdcard/Download/WikiReader/` 实际生成
  `Alice's Adventures in Wonderland-wikireader-offline.html`（690,627 字节），拉回后在断网 Chrome 中
  重新打开为 14 章，无页面错误。
- 截图：`shots/60-apk-phone-welcome.png`、`61-apk-phone-newyorker.png`、`62-apk-phone-toc.png`、
  `63-apk-phone-alice-picked.png`、`64-apk-phone-saved.png`、`65-apk-phone-zuozhuan.png`。

> 真机验证后还修了两个问题并重新发布 APK（`sha256 4c3097e7…`）：WebView 拦截只作用于
> `https://wikireader.local`、不再误拦 `blob:` 图片；`Save offline HTML` 在 App 内只走桥接一次、
> 不再同时触发浏览器下载提示。

/* WikiReader — offline, Wikipedia-styled EPUB reader (clean-room implementation).
   All code is local; no network requests are made at any point. */
(function () {
  "use strict";

  /* ───────────────────────── helpers ───────────────────────── */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const fmtBytes = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const store = {
    get(k, d) { try { const v = localStorage.getItem("wiki-reader:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("wiki-reader:" + k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem("wiki-reader:" + k); } catch {} },
  };

  let toastTimer = null;
  function toast(msg, ms) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms || 2600);
  }

  function downloadBlob(blob, filename) {
    // Android app (WebView) provides a bridge that writes to the public
    // Downloads folder; blob: URLs cannot be downloaded by WebView itself.
    // The payload is streamed in base64 chunks to stay small on the bridge.
    const bridge = window.WikiReaderAndroid;
    if (bridge && typeof bridge.beginSave === "function") {
      toast("正在保存到手机「下载」…", 5000);
      blobToDataURL(blob).then((dataUrl) => {
        try {
          const comma = dataUrl.indexOf(",");
          const head = dataUrl.slice(5, comma);              // e.g. "text/html;base64"
          const mime = head.split(";")[0] || "application/octet-stream";
          const b64 = dataUrl.slice(comma + 1);
          bridge.beginSave(filename, mime);
          const CHUNK = 256 * 1024;                          // multiple of 4 for base64
          for (let i = 0; i < b64.length; i += CHUNK) bridge.appendChunk(b64.slice(i, i + CHUNK));
          bridge.finishSave();
        } catch (e) { toast("保存失败：" + (e && e.message ? e.message : e), 5000); }
      }).catch((e) => toast("保存失败：" + (e && e.message ? e.message : e), 5000));
      return true;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
    return false;
  }

  function hashString(s) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16);
  }

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  const MIME_BY_EXT = {
    html: "text/html", htm: "text/html", xhtml: "application/xhtml+xml", xml: "application/xml",
    css: "text/css", js: "text/javascript", json: "application/json", txt: "text/plain",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml",
    webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon",
    woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
    mp3: "audio/mpeg", mp4: "video/mp4", m4a: "audio/mp4", ogg: "audio/ogg", webm: "video/webm",
  };
  const mimeFor = (path, fallback) => {
    const ext = (path.split(".").pop() || "").toLowerCase();
    return MIME_BY_EXT[ext] || fallback || "application/octet-stream";
  };

  /* ───────────────────────── path helpers ───────────────────────── */
  function normalizePath(p) {
    const parts = [];
    for (const seg of String(p).replace(/\\/g, "/").split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") parts.pop(); else parts.push(seg);
    }
    return parts.join("/");
  }
  function dirname(p) { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); }
  function resolveFrom(baseFile, rel) {
    let clean = String(rel || "").trim();
    try { clean = decodeURIComponent(clean); } catch {}
    clean = clean.replace(/[?#].*$/, "");
    if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return clean; // absolute URL / scheme
    return normalizePath(dirname(baseFile) + "/" + clean);
  }
  function splitHref(href) {
    const s = String(href || "").trim();
    const hashAt = s.indexOf("#");
    let path = hashAt >= 0 ? s.slice(0, hashAt) : s;
    let frag = hashAt >= 0 ? s.slice(hashAt + 1) : "";
    try { frag = decodeURIComponent(frag); } catch {}
    try { path = decodeURIComponent(path); } catch {}
    return { path, frag };
  }
  const isExternalHref = (h) => /^(https?:|mailto:|tel:|ftp:)/i.test(String(h || "").trim());

  /* ───────────────────────── IndexedDB library ───────────────────────── */
  const IDB = (() => {
    let dbp = null;
    function open() {
      if (!dbp) dbp = new Promise((resolve, reject) => {
        if (!("indexedDB" in window)) return reject(new Error("IndexedDB unavailable"));
        const req = indexedDB.open("wiki-reader-library", 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("books")) db.createObjectStore("books", { keyPath: "id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return dbp;
    }
    async function tx(mode, fn) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const t = db.transaction("books", mode);
        const os = t.objectStore("books");
        let result;
        Promise.resolve(fn(os)).then((r) => { result = r; });
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    }
    return {
      put(record) { return tx("readwrite", (os) => new Promise((res, rej) => { const r = os.put(record); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); })); },
      get(id) { return tx("readonly", (os) => new Promise((res, rej) => { const r = os.get(id); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); })); },
      list() { return tx("readonly", (os) => new Promise((res, rej) => { const r = os.getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error); })); },
      del(id) { return tx("readwrite", (os) => new Promise((res, rej) => { const r = os.delete(id); r.onsuccess = () => res(true); r.onerror = () => rej(r.error); })); },
    };
  })();

  /* ───────────────────────── appearance ───────────────────────── */
  const prefs = {
    theme: store.get("theme", "dark"),
    width: store.get("width", "standard"),
    font: store.get("font", "standard"),
  };
  function applyPrefs() {
    const root = document.documentElement;
    root.setAttribute("data-theme", prefs.theme);
    root.setAttribute("data-width", prefs.width);
    root.setAttribute("data-font", prefs.font);
    root.style.colorScheme = prefs.theme;
    for (const [id, key] of [["#font-size-group", "font"], ["#font-size-group-2", "font"]]) {
      $$(id + " button").forEach((b) => b.classList.toggle("is-on", b.dataset[key] === prefs[key]));
    }
    for (const [id, key] of [["#width-group", "width"], ["#width-group-2", "width"]]) {
      $$(id + " button").forEach((b) => b.classList.toggle("is-on", b.dataset[key] === prefs[key]));
    }
    for (const [id, key] of [["#theme-group", "theme"], ["#theme-group-2", "theme"]]) {
      $$(id + " button").forEach((b) => b.classList.toggle("is-on", b.dataset[key] === prefs[key]));
    }
    const t = $("#btn-theme-top");
    if (t) t.textContent = prefs.theme === "dark" ? "Light" : "Dark";
  }
  function setPref(key, value) {
    prefs[key] = value;
    store.set(key, value);
    applyPrefs();
  }

  /* ───────────────────────── EPUB parsing ───────────────────────── */
  function parseXML(text, mime) {
    const doc = new DOMParser().parseFromString(text, mime || "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("XML 解析失败");
    return doc;
  }
  function elsByLocalName(root, name) {
    return Array.from(root.getElementsByTagName("*")).filter((e) => (e.localName || e.nodeName.split(":").pop()) === name);
  }
  function parseMarkup(text) {
    let doc = new DOMParser().parseFromString(text, "application/xhtml+xml");
    if (doc.getElementsByTagName("parsererror").length || !doc.body) {
      const fixed = text.replace(/<(\w[\w:-]*)([^<>]*?)\/>/g, (m, tag, attrs) => {
        if (/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(tag)) return m;
        return "<" + tag + attrs + "></" + tag + ">";
      });
      doc = new DOMParser().parseFromString(fixed, "text/html");
    }
    return doc;
  }

  async function parseEpub(arrayBuffer, fileName) {
    if (typeof JSZip === "undefined") throw new Error("JSZip 未加载");
    const zip = await JSZip.loadAsync(arrayBuffer);
    const fileMap = new Map();
    zip.forEach((rel, file) => { if (!file.dir) fileMap.set(normalizePath(rel), file); });
    const readText = async (path) => {
      const f = fileMap.get(path) || fileMap.get(decodeURIComponent(path));
      if (!f) return null;
      return f.async("string");
    };
    const readBytes = async (path) => {
      const f = fileMap.get(path) || fileMap.get(decodeURIComponent(path));
      if (!f) return null;
      return f.async("uint8array");
    };
    const container = await readText("META-INF/container.xml");
    if (!container) throw new Error("不是有效的 EPUB：缺少 META-INF/container.xml");
    const cdoc = parseXML(container);
    const rootfile = elsByLocalName(cdoc, "rootfile")[0];
    const opfPath = normalizePath(rootfile ? rootfile.getAttribute("full-path") : "");
    const opfText = await readText(opfPath);
    if (!opfText) throw new Error("不是有效的 EPUB：找不到 OPF 清单");
    const opf = parseXML(opfText);

    const dc = (name) => norm((elsByLocalName(opf, name)[0] || {}).textContent || "");
    const meta = {
      title: dc("title") || fileName.replace(/\.epub$/i, ""),
      author: dc("creator") || "",
      language: dc("language") || "",
      publisher: dc("publisher") || "",
      description: dc("description").replace(/<[^>]+>/g, "").slice(0, 500),
      rights: dc("rights") || "",
      date: dc("date") || "",
      source: dc("identifier") || "",
    };

    const manifest = new Map();
    for (const item of elsByLocalName(opf, "item")) {
      const id = item.getAttribute("id");
      const href = item.getAttribute("href") || "";
      manifest.set(id, {
        id,
        path: resolveFrom(opfPath, href),
        mediaType: item.getAttribute("media-type") || "",
        properties: item.getAttribute("properties") || "",
      });
    }
    const spineEl = elsByLocalName(opf, "spine")[0];
    const spine = [];
    if (spineEl) for (const ref of elsByLocalName(spineEl, "itemref")) {
      const item = manifest.get(ref.getAttribute("idref"));
      if (item && !/nav/.test(item.properties)) spine.push(item);
    }
    if (!spine.length) throw new Error("EPUB 中没有可读的正文（spine 为空）");

    // ── images: object URLs for viewing, data URLs for export ──
    const imageUrls = new Map();   // zip path -> blob URL
    const imageData = new Map();   // zip path -> data URL
    const usedImages = new Set();
    async function imageUrl(path) {
      if (imageUrls.has(path)) return imageUrls.get(path);
      const bytes = await readBytes(path);
      if (!bytes) { imageUrls.set(path, null); return null; }
      const blob = new Blob([bytes], { type: mimeFor(path) });
      const url = URL.createObjectURL(blob);
      imageUrls.set(path, url);
      usedImages.add(path);
      return url;
    }
    async function imageDataUrl(path) {
      if (imageData.has(path)) return imageData.get(path);
      const bytes = await readBytes(path);
      if (!bytes) { imageData.set(path, null); return null; }
      const blob = new Blob([bytes], { type: mimeFor(path) });
      const data = await blobToDataURL(blob);
      imageData.set(path, data);
      return data;
    }

    // ── TOC ──
    let toc = [];
    const navItem = Array.from(manifest.values()).find((m) => /\bnav\b/.test(m.properties));
    if (navItem) {
      const navText = await readText(navItem.path);
      if (navText) {
        try {
          const ndoc = parseMarkup(navText);
          const navs = Array.from(ndoc.querySelectorAll("nav"));
          const tocNav = navs.find((n) => /toc/i.test(n.getAttribute("epub:type") || n.getAttribute("type") || "")) || navs[0];
          if (tocNav) {
            const walkList = (ol, depth) => {
              for (const li of Array.from(ol.children).filter((c) => String(c.tagName).toUpperCase() === "LI")) {
                const a = Array.from(li.children).find((c) => { const t = String(c.tagName).toUpperCase(); return t === "A" || t === "SPAN"; });
                if (a) {
                  const label = norm(a.textContent);
                  const href = a.getAttribute("href") || "";
                  if (href) {
                    const { path, frag } = splitHref(href);
                    toc.push({ label, path: resolveFrom(navItem.path, path), frag, depth });
                  }
                }
                for (const child of Array.from(li.children).filter((c) => { const t = String(c.tagName).toUpperCase(); return t === "OL" || t === "UL"; })) walkList(child, depth + 1);
              }
            };
            const firstList = tocNav.querySelector("ol, ul");
            if (firstList) walkList(firstList, 0);
          }
        } catch {}
      }
    }
    if (!toc.length) {
      const ncxItem = Array.from(manifest.values()).find((m) => /dtbncx/i.test(m.mediaType)) ||
        (spineEl ? manifest.get(spineEl.getAttribute("toc")) : null);
      if (ncxItem) {
        const ncxText = await readText(ncxItem.path);
        if (ncxText) {
          try {
            const ndoc = parseXML(ncxText);
            const navMap = elsByLocalName(ndoc, "navMap")[0];
            const walkPoints = (parent, depth) => {
              for (const p of Array.from(parent.children).filter((c) => c.localName === "navPoint")) {
                const label = norm((elsByLocalName(p, "navLabel")[0] || {}).textContent || "");
                const src = (elsByLocalName(p, "content")[0] || {}).getAttribute("src") || "";
                if (src) {
                  const { path, frag } = splitHref(src);
                  toc.push({ label, path: resolveFrom(ncxItem.path, path), frag, depth });
                }
                walkPoints(p, depth + 1);
              }
            };
            if (navMap) walkPoints(navMap, 0);
          } catch {}
        }
      }
    }

    // ── chapters ──
    const chapters = [];
    const pathToIndex = new Map();
    for (const item of spine) {
      const html = await readText(item.path);
      if (html == null) continue;
      let doc;
      try { doc = parseMarkup(html); } catch { continue; }
      const body = doc.body;
      if (!body) continue;
      // strip non-content nodes
      for (const sel of ["script", "style", "link", "iframe", "object", "embed"]) body.querySelectorAll(sel).forEach((n) => n.remove());
      body.querySelectorAll("*").forEach((el) => {
        for (const attr of Array.from(el.attributes)) if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      });
      const idx = chapters.length;
      const prefix = "ch-" + idx + "-";
      // prefix ids and <a name>
      body.querySelectorAll("[id]").forEach((el) => { el.id = prefix + el.id; });
      body.querySelectorAll("a[name]").forEach((el) => { const n = el.getAttribute("name"); if (n) el.id = prefix + n; el.removeAttribute("name"); });
      // title
      const firstHeading = body.querySelector("h1, h2, h3, h4");
      let title = firstHeading ? norm(firstHeading.textContent) : "";
      // images: src / xlink:href
      for (const el of Array.from(body.querySelectorAll("img, image, source"))) {
        const attr = el.getAttribute("src") || el.getAttribute("xlink:href") || el.getAttribute("href") || el.getAttribute("srcset");
        if (!attr) continue;
        if (/^data:/.test(attr) || isExternalHref(attr)) continue;
        const resolved = resolveFrom(item.path, attr);
        if (String(el.tagName).toUpperCase() === "IMG") {
          el.setAttribute("src", "wikiimg:" + encodeURIComponent(resolved));
          el.removeAttribute("srcset");
        } else {
          el.setAttribute("href", "wikiimg:" + encodeURIComponent(resolved));
          if (el.getAttribute("xlink:href")) el.setAttribute("xlink:href", "wikiimg:" + encodeURIComponent(resolved));
        }
      }
      // links
      body.querySelectorAll("a[href]").forEach((a) => {
        const href = a.getAttribute("href");
        if (!href) return;
        if (isExternalHref(href)) { a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener noreferrer"); return; }
        const { path, frag } = splitHref(href);
        if (!path) { a.setAttribute("href", frag ? "#" + prefix + frag : "#"); return; }
        a.setAttribute("data-epub-href", resolveFrom(item.path, path) + (frag ? "#" + frag : ""));
        a.setAttribute("href", "#");
      });
      const htmlOut = body.innerHTML;
      chapters.push({ id: "ch-" + idx, path: item.path, title: title || "", html: htmlOut, text: "" });
      pathToIndex.set(item.path, idx);
    }
    if (!chapters.length) throw new Error("EPUB 中没有可解析的章节");
    chapters.forEach((ch, i) => {
      if (!ch.title) {
        const t = toc.find((e) => pathToIndex.get(e.path) === i);
        ch.title = (t && t.label) || ("Chapter " + (i + 1));
      }
    });
    // fix internal cross-chapter links now that we know all paths
    chapters.forEach((ch, i) => {
      ch.html = ch.html.replace(/href="#"/g, ""); // no-op guard
    });
    // Rebuild DOM per chapter to fix data-epub-href links (cheap second pass with regex on serialized markup)
    chapters.forEach((ch, i) => {
      ch.html = ch.html.replace(/<a\b([^>]*?)data-epub-href="([^"]*)"([^>]*)>/g, (m, pre, target, post) => {
        const [p, frag] = target.split("#");
        const j = pathToIndex.get(p);
        if (j == null) return m.replace(/\sdata-epub-href="[^"]*"/, "");
        const href = "#" + "ch-" + j + "-" + (frag || "");
        return "<a" + pre.replace(/\shref="#"/, "") + ' href="' + esc(href) + '"' + post.replace(/\shref="#"/, "") + ">";
      });
    });
    // ── TOC → normalized entries, injecting missing anchors ──
    const tocEntries = [];
    for (const e of toc) {
      let idx = pathToIndex.get(e.path);
      if (idx == null) continue;
      const label = e.label || chapters[idx].title;
      let targetId = "ch-" + idx + (e.frag ? "-" + e.frag : "");
      if (e.frag && !chapters[idx].html.includes('id="' + esc(targetId) + '"')) {
        chapters[idx].html = '<span id="' + esc(targetId) + '" class="ee-anchor"></span>' + chapters[idx].html;
      }
      if (!e.frag) targetId = "ch-" + idx;
      tocEntries.push({ label, targetId, depth: e.depth, chapterIndex: idx });
    }
    if (!tocEntries.length) {
      chapters.forEach((ch, i) => tocEntries.push({ label: ch.title, targetId: "ch-" + i, depth: 0, chapterIndex: i }));
    }
    // chapter text for search
    chapters.forEach((ch) => { ch.text = norm(ch.html.replace(/<[^>]+>/g, " ")); });
    // cover
    let coverPath = "";
    const coverItem = Array.from(manifest.values()).find((m) => /\bcover-image\b/.test(m.properties));
    if (coverItem) coverPath = coverItem.path;
    if (!coverPath) {
      const metaCover = Array.from(opf.getElementsByTagName("*")).find((el) => el.localName === "meta" && el.getAttribute("name") === "cover");
      if (metaCover) { const it = manifest.get(metaCover.getAttribute("content")); if (it) coverPath = it.path; }
    }
    if (!coverPath) { const it = Array.from(manifest.values()).find((m) => /cover/i.test(m.id) && /^image\//.test(m.mediaType)); if (it) coverPath = it.path; }
    if (coverPath && !fileMap.has(coverPath)) coverPath = "";
    const coverUrl = coverPath ? await imageUrl(coverPath) : null;
    const coverData = coverPath ? await imageDataUrl(coverPath) : null;

    return {
      meta, chapters, toc: tocEntries,
      imageUrls, imageData, usedImages, coverPath, coverUrl, coverData,
      // lazily read + cache any image as a data: URL (used by export for
      // images that were never scrolled into view during reading)
      imageDataUrl,
      fileName: fileName || "", size: arrayBuffer.byteLength,
    };
  }

  /* ───────────────────────── book state / rendering ───────────────────────── */
  let current = null; // { data: parsed book (or embedded), id, title, ... }
  let tocLinks = [];
  let activeTocId = "";
  let chapterEls = [];

  function resolveImages(root, data) {
    root.querySelectorAll("img[src^='wikiimg:'], image[href^='wikiimg:'], source[src^='wikiimg:']").forEach((el) => {
      const tag = String(el.tagName).toUpperCase();
      const attr = tag === "IMG" || tag === "SOURCE" ? "src" : "href";
      const raw = el.getAttribute(attr) || el.getAttribute("href") || "";
      const path = decodeURIComponent(raw.slice("wikiimg:".length));
      const url = data.imageUrls.get(path);
      if (url) {
        el.setAttribute(attr, url);
        if (tag !== "IMG" && el.getAttribute("xlink:href")) el.setAttribute("xlink:href", url);
      } else el.remove();
    });
  }

  function renderBook(data, opts) {
    opts = opts || {};
    current = { data, id: opts.id || "", title: data.meta.title || "Untitled", embedded: !!opts.embedded };
    const content = $("#book-content");
    content.innerHTML = "";
    // infobox (Wikipedia-style) + chapters
    let html = "";
    if (data.coverUrl || data.coverData) {
      const coverSrc = data.coverUrl || data.coverData;
      html += '<aside class="infobox" aria-label="About this book">' +
        '<div class="infobox-title">' + esc(data.meta.title) + "</div>" +
        '<div class="infobox-image"><img alt="Book cover" src="' + esc(coverSrc) + '"></div>' +
        '<table class="infobox-table"><tbody>' +
        (data.meta.author ? "<tr><th>Author</th><td>" + esc(data.meta.author) + "</td></tr>" : "") +
        (data.meta.language ? "<tr><th>Language</th><td>" + esc(data.meta.language) + "</td></tr>" : "") +
        (data.meta.publisher ? "<tr><th>Publisher</th><td>" + esc(data.meta.publisher) + "</td></tr>" : "") +
        (data.meta.date ? "<tr><th>Published</th><td>" + esc(data.meta.date) + "</td></tr>" : "") +
        "<tr><th>Chapters</th><td>" + data.chapters.length + "</td></tr>" +
        "</tbody></table></aside>";
    }
    data.chapters.forEach((ch, i) => {
      html += '<section class="chapter" id="' + esc(ch.id) + '" data-index="' + i + '" aria-label="' + esc(ch.title) + '">' + ch.html + "</section>";
    });
    content.innerHTML = html;
    content.classList.toggle("calibre-body", !!data.calibre);
    if (data.imageUrls && typeof data.imageUrls.get === "function") resolveImages(content, data);
    // meta strip
    const bits = [];
    if (data.meta.author) bits.push("<span><b>Author</b> " + esc(data.meta.author) + "</span>");
    if (data.meta.language) bits.push("<span><b>Language</b> " + esc(data.meta.language) + "</span>");
    bits.push("<span><b>Chapters</b> " + data.chapters.length + "</span>");
    if (data.meta.publisher) bits.push("<span><b>Publisher</b> " + esc(data.meta.publisher) + "</span>");
    if (data.meta.rights) bits.push("<span><b>Rights</b> " + esc(data.meta.rights) + "</span>");
    if (data.fileName) bits.push("<span><b>File</b> " + esc(data.fileName) + " · " + fmtBytes(data.size || 0) + "</span>");
    $("#book-meta-strip").innerHTML = bits.join("");
    // headings ids already set inside html; chapterEls
    chapterEls = $$("section.chapter", content);
    // page title
    $("#page-title").textContent = data.meta.title || "WikiReader";
    $("#sticky-title").textContent = data.meta.title || "WikiReader";
    document.title = (data.meta.title || "WikiReader") + " — WikiReader";
    $("#footer-book").textContent = data.meta.title + (data.meta.author ? " · " + data.meta.author : "") + " · " + data.chapters.length + " chapters";
    $("#printfooter").textContent = "This page was rendered offline by WikiReader from " + (data.fileName || "the embedded EPUB") + ". Text and images belong to their respective authors.";
    // TOC
    renderToc(data.toc);
    // toggle views
    $("#welcome").hidden = true;
    $("#mw-body").hidden = false;
    $("#modal-backdrop").hidden = true;
    // offline-conversion banner
    const banner = $("#convert-banner");
    if (banner && !opts.embedded) {
      banner.hidden = false;
      $("#convert-banner-info").textContent = "《" + (data.meta.title || "") + "》 was converted to this continuous article right in your browser — " + data.chapters.length + " chapters, " + fmtBytes(data.size || 0) + ". Save it as a single offline HTML file to read anytime without network.";
    } else if (banner) banner.hidden = true;
    // restore position
    const posKey = "pos:" + (opts.id || "embedded");
    const saved = opts.embedded ? 0 : (store.get(posKey, 0) || 0);
    requestAnimationFrame(() => {
      window.scrollTo(0, saved || 0);
      updateActiveToc();
      if (opts.embedded) window.scrollTo(0, 0);
    });
    current.posKey = posKey;
  }

  function numberToc(entries) {
    const counters = [];
    return entries.map((e) => {
      const d = Math.min(e.depth || 0, 8);
      counters.length = d + 1;
      for (let i = 0; i < d; i++) if (counters[i] == null) counters[i] = 0;
      counters[d] = (counters[d] || 0) + 1;
      const label = counters.map((n, i) => (n || 1)).join(".");
      return Object.assign({}, e, { number: label });
    });
  }

  function renderToc(entries) {
    const numbered = numberToc(entries);
    // Build a nested tree first (flat entries order is preserved); recursive
    // rendering with a local index cursor could spin forever on a depth change.
    const root = { children: [] };
    const stack = [{ depth: -1, children: root.children }];
    for (const e of numbered) {
      while (stack.length > 1 && e.depth <= stack[stack.length - 1].depth) stack.pop();
      const node = { entry: e, children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push({ depth: e.depth, children: node.children });
    }
    const build = (nodes, host) => {
      for (const node of nodes) {
        const e = node.entry;
          const li = document.createElement("li");
          li.className = "vector-toc-item";
          const a = document.createElement("a");
          a.className = "vector-toc-link";
          a.href = "#" + e.targetId;
          a.dataset.target = e.targetId;
          a.innerHTML = '<span class="vector-toc-number">' + esc(e.number) + "</span>" + esc(e.label);
          a.addEventListener("click", (ev) => {
            ev.preventDefault();
            scrollToTarget(e.targetId);
            closeMobileSidebar();
          });
          li.appendChild(a);
        if (node.children.length) {
          const sub = document.createElement("ul");
          sub.className = "vector-toc-list";
          li.appendChild(sub);
          build(node.children, sub);
        }
        host.appendChild(li);
      }
    };
    for (const id of ["#toc", "#toc-panel-list"]) {
      const host = $(id);
      if (!host) continue;
      host.innerHTML = "";
      if (!numbered.length) { host.innerHTML = '<div class="vector-toc-empty">No sections in this book.</div>'; continue; }
      const ul = document.createElement("ul");
      ul.className = "vector-toc-list";
      host.appendChild(ul);
      build(root.children, ul);
    }
    tocLinks = $$("#toc .vector-toc-link");
  }

  function scrollToTarget(targetId) {
    const el = document.getElementById(targetId);
    if (!el) return;
    const y = el.getBoundingClientRect().top + window.scrollY - 112;
    window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
    el.classList.add("ee-flash");
    setTimeout(() => el.classList.remove("ee-flash"), 1500);
  }

  function updateActiveToc() {
    if (!current) return;
    const y = window.scrollY + 130;
    let best = "";
    // use TOC targets in document order
    for (const a of tocLinks) {
      const el = document.getElementById(a.dataset.target);
      if (!el) continue;
      const top = el.getBoundingClientRect().top + window.scrollY;
      if (top <= y) best = a.dataset.target; else break;
    }
    if (best === activeTocId) { savePosThrottled(); return; }
    activeTocId = best;
    for (const a of tocLinks) a.classList.toggle("is-active", a.dataset.target === best);
    savePosThrottled();
  }

  let savePosTimer = null;
  function savePosThrottled() {
    if (!current || current.embedded) return;
    clearTimeout(savePosTimer);
    savePosTimer = setTimeout(() => {
      if (current && current.posKey) store.set(current.posKey, Math.round(window.scrollY));
    }, 300);
  }

  /* ───────────────────────── open EPUB ───────────────────────── */
  let opening = false;
  async function openEpubArrayBuffer(buf, fileName, metaExtra) {
    if (opening) return;
    opening = true;
    try {
      toast("正在解析 EPUB…", 4000);
      await sleep(30);
      const data = await parseEpub(buf, fileName);
      // id for library
      const id = hashString((fileName || "") + ":" + buf.byteLength + ":" + (metaExtra && metaExtra.lastModified || ""));
      data.lastModified = metaExtra && metaExtra.lastModified || 0;
      // persist in library (best effort)
      try {
        await IDB.put({
          id, title: data.meta.title, author: data.meta.author, size: buf.byteLength,
          fileName, addedAt: Date.now(), lastOpened: Date.now(), data: buf,
        });
        store.set("lastBookId", id);
      } catch (e) { console.warn("library save failed", e); }
      renderBook(data, { id });
      $("#welcome-stats").hidden = true;
      toast("已打开《" + data.meta.title + "》 · " + data.chapters.length + " 章", 2400);
    } catch (err) {
      console.error(err);
      toast("无法打开 EPUB：" + (err && err.message ? err.message : String(err)), 5000);
    } finally {
      opening = false;
    }
  }

  async function openFile(file) {
    if (!file) return;
    if (!/\.epub$/i.test(file.name) && file.type !== "application/epub+zip") {
      // still try; some systems report empty type
    }
    try {
      const buf = await file.arrayBuffer();
      await openEpubArrayBuffer(buf, file.name, { lastModified: file.lastModified });
    } catch (err) {
      toast("读取文件失败：" + err.message, 5000);
    }
  }

  /* ───────────────────────── welcome / library ───────────────────────── */
  async function refreshWelcome() {
    const stats = $("#welcome-stats");
    let books = [];
    try { books = await IDB.list(); } catch {}
    books.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
    if (!books.length) { stats.hidden = true; return; }
    stats.hidden = false;
    stats.innerHTML = "In your offline library: " + books.slice(0, 6).map((b) => "<b>" + esc(b.title) + "</b>").join(" · ") +
      ' — <a href="#" id="welcome-library-link">open library</a>';
    const l = $("#welcome-library-link");
    if (l) l.addEventListener("click", (e) => { e.preventDefault(); showLibrary(); });
  }

  function openModal(title, html) {
    $("#modal-title").textContent = title;
    $("#modal-body").innerHTML = html;
    $("#modal-backdrop").hidden = false;
  }
  function closeModal() { $("#modal-backdrop").hidden = true; }

  async function showLibrary() {
    let books = [];
    try { books = await IDB.list(); } catch (e) { openModal("Library", "<p>IndexedDB 不可用：" + esc(e.message) + "</p>"); return; }
    books.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
    const rows = books.map((b) => '<li class="library-item"><span><b>' + esc(b.title) + "</b>" + (b.author ? " — " + esc(b.author) : "") +
      ' <small>(' + fmtBytes(b.size || 0) + ")</small></span><span><button data-open=\"" + esc(b.id) + '">Open</button><button data-del="' + esc(b.id) + '">Remove</button></span></li>').join("");
    openModal("Library — saved offline", books.length
      ? "<p>Books are stored in this browser's IndexedDB and open with no network connection.</p><ul class=\"library-list\">" + rows + "</ul>"
      : "<p>No books saved yet. Open an EPUB or load the sample book.</p>");
    $$("#modal-body [data-open]").forEach((b) => b.addEventListener("click", async () => {
      const rec = await IDB.get(b.dataset.open);
      if (!rec) return;
      closeModal();
      await IDB.put(Object.assign({}, rec, { lastOpened: Date.now() }));
      store.set("lastBookId", rec.id);
      await openEpubArrayBuffer(rec.data, rec.fileName, { lastModified: rec.lastModified || rec.lastModified });
      current.id = rec.id;
      current.posKey = "pos:" + rec.id;
      const saved = store.get("pos:" + rec.id, 0);
      requestAnimationFrame(() => window.scrollTo(0, saved || 0));
    }));
    $$("#modal-body [data-del]").forEach((b) => b.addEventListener("click", async () => {
      await IDB.del(b.dataset.del);
      if (store.get("lastBookId") === b.dataset.del) store.del("lastBookId");
      showLibrary();
    }));
  }

  /* ───────────────────────── self-contained HTML export ───────────────────────── */
  async function buildStandaloneHtml() {
    if (!current) return null;
    const data = current.data;
    // 1) replace wikiimg: with data URLs. Image bytes are cached lazily (only
    //   when an image is first displayed), so collect every referenced image
    //   that was never scrolled into view and inline it from the original
    //   EPUB bytes via data.imageData (or data.imageDataUrl for Calibre books).
    const pending = new Set();
    data.chapters.forEach((ch) => {
      String(ch.html || "").replace(/wikiimg:([^"'\s>]+)/g, (m, enc) => { pending.add(decodeURIComponent(enc)); return m; });
    });
    if (pending.size && data.imageData && typeof data.imageData.get === "function" && typeof data.imageDataUrl === "function") {
      await Promise.all(Array.from(pending).map(async (p) => {
        if (!data.imageData.get(p)) {
          try { await data.imageDataUrl(p); } catch (e) { /* missing image */ }
        }
      }));
    }
    const images = {};
    const chapters = data.chapters.map((ch) => {
      // NOTE: must be \s (single backslash) — previously "\\s" split on the
      // letter "s", truncating any path containing an "s" (e.g. images%2FMap_1.jpg).
      let html = ch.html.replace(/wikiimg:([^"'\s>]+)/g, (m, enc) => {
        const p = decodeURIComponent(enc);
        if (!(p in images)) {
          const d = data.imageData && typeof data.imageData.get === "function" ? data.imageData.get(p) : "";
          images[p] = d || "";
        }
        return images[p] || "";
      });
      return { id: ch.id, title: ch.title, html };
    });
    const embedded = {
      meta: data.meta, chapters, toc: data.toc, coverData: data.coverData || "",
      fileName: data.fileName || "", size: data.size || 0,
      calibre: !!data.calibre,
    };
    const json = JSON.stringify(embedded).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    // 2) clone the current document (in the built dist/index.html CSS+JS are inline)
    const doc = document.documentElement.cloneNode(true);
    // reset dynamic bits
    const q = (s) => doc.querySelector(s);
    q("#book-content").innerHTML = "";
    q("#book-meta-strip").innerHTML = "";
    q("#toc").innerHTML = ""; q("#toc-panel-list").innerHTML = "";
    q("#mw-body").setAttribute("hidden", "");
    q("#welcome").removeAttribute("hidden");
    q("#modal-backdrop").setAttribute("hidden", "");
    q("#toast").setAttribute("hidden", "");
    q("#search-results").setAttribute("hidden", "");
    q("#book-content").removeAttribute("class");
    q("#page-title").textContent = "WikiReader";
    q("#sticky-title").textContent = "WikiReader";
    q("#footer-book").textContent = "No book loaded";
    q("#printfooter").textContent = "";
    q("#appearance-panel").removeAttribute("hidden");
    q("#toc-panel").setAttribute("hidden", "");
    const builtin = q("#welcome-builtin");
    if (builtin) builtin.remove();
    q("title").textContent = data.meta.title + " — WikiReader";
    // ensure the inlined assets exist (dist build); if not, inline them from fetch
    return { doc, json };
  }

  async function exportStandalone() {
    if (!current) { toast("先打开一本书"); return; }
    try {
      toast("正在生成单文件离线版…", 5000);
      const { doc, json } = await buildStandaloneHtml();
      // In the built single-file app, style/script are already inline. In dev mode they are not.
      const ensureInline = async (selector, attr, path) => {
        const el = doc.querySelector(selector);
        if (el && !el.getAttribute("src") && !el.getAttribute("href") && !el.hasAttribute("data-inline")) {
          // style tags with content are fine; script with content is fine
        }
        if (el && el.getAttribute(attr)) {
          const text = await (await fetch(el.getAttribute(attr))).text();
          const replacement = document.createElement(el.tagName.toLowerCase());
          if (el.tagName === "LINK") { replacement.setAttribute("id", "reader-css"); replacement.textContent = text; }
          else { replacement.setAttribute("id", el.id || "reader-script"); replacement.textContent = text; }
          el.replaceWith(replacement);
        }
      };
      try {
        await ensureInline('link[rel="stylesheet"]', "href");
        await ensureInline('script[src*="reader.js"]', "src");
        await ensureInline('script[src*="jszip"]', "src");
      } catch (e) { /* file:// fetch not allowed — dist build is already inline */ }
      // Remove the old embedded book if any
      doc.querySelectorAll("#embedded-book").forEach((n) => n.remove());
      const script = doc.ownerDocument.createElement("script");
      script.id = "embedded-book";
      script.type = "application/json";
      script.textContent = json;
      doc.querySelector("body").appendChild(script);
      // The inline app script must run after the embedded JSON. In dist it is before it;
      // the app boots on DOMContentLoaded (which fires after the whole document is parsed), so it is fine.
      const html = "<!DOCTYPE html>\n" + doc.outerHTML;
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const safe = (data_title(current.data.meta.title) || "book") + "-wikireader-offline.html";
      if (downloadBlob(blob, safe) === true) return; // Android app bridge saved it
      const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
      toast((mobile ? "已生成离线 HTML 文件：" : "已下载单文件离线版：") + safe + "（" + fmtBytes(blob.size) + "）" + (mobile ? " — 若浏览器未自动下载，请到「下载」中查看，用 Chrome 打开即可离线阅读" : ""), 6500);
    } catch (err) {
      console.error(err);
      toast("导出失败：" + err.message, 5000);
    }
  }
  function data_title(t) { return String(t || "").replace(/[\\/:*?"<>|]+/g, "").trim().slice(0, 60); }

  /* ───────────────────────── embedded book loader ───────────────────────── */
  function loadEmbedded() {
    const el = document.getElementById("embedded-book");
    if (!el) return false;
    let payload;
    try { payload = JSON.parse(el.textContent); } catch (e) { console.warn("embedded book invalid", e); return false; }
    const imageUrls = new Map();
    const imageData = new Map();
    // Chapters already contain data: URLs after export; imageUrls not needed.
    const data = {
      meta: payload.meta || {}, chapters: payload.chapters || [], toc: payload.toc || [],
      coverUrl: payload.coverData || "", coverData: payload.coverData || "",
      fileName: payload.fileName || "", size: payload.size || 0,
      imageUrls, imageData,
      calibre: !!payload.calibre,
    };
    // If chapters still carry wikiimg: (should not), strip them
    data.chapters.forEach((ch) => {
      ch.html = ch.html.replace(/src="wikiimg:[^"]*"/g, 'src=""');
      ch.text = norm(String(ch.html || "").replace(/<[^>]+>/g, " "));
    });
    renderBook(data, { embedded: true });
    return true;
  }

  /* ───────────────────────── search ───────────────────────── */
  let searchTimer = null;
  function runSearch(q) {
    const box = $("#search-results");
    q = norm(q);
    if (!q || !current) { box.hidden = true; box.innerHTML = ""; return; }
    const needle = q.toLowerCase();
    const hits = [];
    current.data.chapters.forEach((ch, i) => {
      const text = ch.text || "";
      const lower = text.toLowerCase();
      let from = 0, found = 0;
      while (found < 2) {
        const at = lower.indexOf(needle, from);
        if (at < 0) break;
        const start = Math.max(0, at - 45), end = Math.min(text.length, at + needle.length + 75);
        hits.push({ chapterIndex: i, title: ch.title, snippet: (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "") });
        from = at + needle.length; found++;
      }
    });
    // title hits first
    hits.sort((a, b) => (b.title.toLowerCase().includes(needle) ? 1 : 0) - (a.title.toLowerCase().includes(needle) ? 1 : 0));
    const top = hits.slice(0, 14);
    if (!top.length) { box.innerHTML = '<div class="search-empty">No results for “' + esc(q) + '”</div>'; box.hidden = false; return; }
    box.innerHTML = top.map((h, i) => '<a href="#ch-' + h.chapterIndex + '" class="search-result" data-ch="' + h.chapterIndex + '"><div class="search-result-title">' + esc(h.title) + '</div><div class="search-result-snippet">' + esc(h.snippet) + "</div></a>").join("");
    box.hidden = false;
    $$(".search-result", box).forEach((a) => a.addEventListener("click", (ev) => {
      ev.preventDefault();
      box.hidden = true;
      const idx = Number(a.dataset.ch);
      const sec = document.getElementById("ch-" + idx);
      if (sec) {
        window.scrollTo({ top: Math.max(0, sec.getBoundingClientRect().top + window.scrollY - 112), behavior: "smooth" });
        sec.classList.add("ee-flash");
        setTimeout(() => sec.classList.remove("ee-flash"), 1500);
      }
    }));
  }

  /* ───────────────────────── UI wiring ───────────────────────── */
  function closeMobileSidebar() { $(".mw-page-container").classList.remove("sidebar-open"); $("#btn-menu").setAttribute("aria-expanded", "false"); }

  function wire() {
    applyPrefs();
    // appearance controls (two copies)
    for (const id of ["#font-size-group", "#font-size-group-2"]) $$(id + " button").forEach((b) => b.addEventListener("click", () => setPref("font", b.dataset.size)));
    for (const id of ["#width-group", "#width-group-2"]) $$(id + " button").forEach((b) => b.addEventListener("click", () => setPref("width", b.dataset.width)));
    for (const id of ["#theme-group", "#theme-group-2"]) $$(id + " button").forEach((b) => b.addEventListener("click", () => setPref("theme", b.dataset.theme)));
    $("#btn-theme-top").addEventListener("click", (e) => { e.preventDefault(); setPref("theme", prefs.theme === "dark" ? "light" : "dark"); });
    $("#appearance-hide").addEventListener("click", () => { $("#appearance-panel").hidden = true; toast("Appearance panel hidden — use the Dark/Light link in the header to switch theme"); });
    // file open — every entry point is a native <label><input type="file">, so the
    // browser opens its own file chooser directly (works even where a scripted
    // input.click() is blocked, e.g. some mobile browsers / embedded WebViews).
    const fileInputs = $$('input.wiki-file-input[type="file"]');
    if (!fileInputs.length) console.warn("WikiReader: no file inputs found");
    for (const inp of fileInputs) {
      inp.addEventListener("change", () => {
        const f = inp.files && inp.files[0];
        if (f) openFile(f);
        try { inp.value = ""; } catch {}
      });
      inp.addEventListener("click", (e) => e.stopPropagation());
    }
    // "Convert another EPUB" inside the banner is also a label → no JS needed.
    $("#welcome-demo").addEventListener("click", (e) => { e.preventDefault(); loadSample(); });
    $("#menu-demo").addEventListener("click", (e) => { e.preventDefault(); loadSample(); });
    // drag & drop
    const overlay = $("#drop-overlay");
    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) { e.preventDefault(); dragDepth++; overlay.hidden = false; } });
    window.addEventListener("dragover", (e) => { e.preventDefault(); });
    window.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) overlay.hidden = true; });
    window.addEventListener("drop", (e) => {
      e.preventDefault(); dragDepth = 0; overlay.hidden = true;
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) openFile(f);
    });
    // paste
    window.addEventListener("paste", (e) => {
      const items = e.clipboardData && e.clipboardData.files;
      if (items && items.length && /\.epub$/i.test(items[0].name || "")) openFile(items[0]);
    });
    // export / print
    $("#menu-download").addEventListener("click", (e) => { e.preventDefault(); exportStandalone(); });
    $("#btn-save-offline").addEventListener("click", (e) => { e.preventDefault(); exportStandalone(); });
    $("#menu-print").addEventListener("click", (e) => { e.preventDefault(); window.print(); });
    $("#btn-library-top").addEventListener("click", (e) => { e.preventDefault(); showLibrary(); });
    $("#modal-close").addEventListener("click", closeModal);
    $("#modal-backdrop").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeModal(); });
    // menu & toc
    $("#btn-menu").addEventListener("click", () => {
      const p = $(".mw-page-container");
      const open = p.classList.toggle("sidebar-open");
      $("#btn-menu").setAttribute("aria-expanded", String(open));
    });
    const toggleTocPanel = (e) => { e.preventDefault(); const p = $("#toc-panel"); p.hidden = !p.hidden; };
    $("#btn-toc-top").addEventListener("click", toggleTocPanel);
    $("#toc-hide").addEventListener("click", () => { $("#toc-panel").hidden = true; });
    // tabs / decorative anchors
    for (const id of ["#tab-talk", "#btn-edit", "#btn-history", "#btn-bookmark", "#tab-talk-2", "#tab-edit-2", "#tab-history-2", "#tab-tools"]) {
      const el = $(id); if (el) el.addEventListener("click", (e) => { e.preventDefault(); toast("离线阅读模式：这是维基百科风格的界面装饰项"); });
    }
    $("#brand-link").addEventListener("click", (e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); });
    $("#footer-top").addEventListener("click", (e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); });
    // search
    const si = $("#search-input");
    si.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(si.value), 120); });
    si.addEventListener("focus", () => { if (si.value) runSearch(si.value); });
    $("#search-btn").addEventListener("click", () => runSearch(si.value));
    document.addEventListener("click", (e) => { if (!e.target.closest(".vector-search-box")) $("#search-results").hidden = true; });
    // keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { closeModal(); $("#search-results").hidden = true; closeMobileSidebar(); $("#toc-panel").hidden = true; return; }
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "/") { e.preventDefault(); si.focus(); }
      if (e.key === "t") setPref("theme", prefs.theme === "dark" ? "light" : "dark");
    });
    // scroll spy
    let raf = 0;
    window.addEventListener("scroll", () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; updateActiveToc(); }); }, { passive: true });
    window.addEventListener("beforeunload", () => { if (current && !current.embedded && current.posKey) store.set(current.posKey, Math.round(window.scrollY)); });
  }

  async function loadSample() {
    try {
      const res = await fetch("samples/pg11-images.epub");
      if (!res.ok) throw new Error("HTTP " + res.status);
      const buf = await res.arrayBuffer();
      await openEpubArrayBuffer(buf, "pg11-images.epub", { lastModified: 0 });
    } catch (err) {
      toast("示例书加载失败：" + err.message + "（单文件版已内置示例书）", 5000);
    }
  }

  /* ───────────────────────── boot ───────────────────────── */
  async function boot() {
    wire();
    if (loadEmbedded()) return;
    // EPUB handed to the Android app via "Open with / 打开方式" arrives as
    // same-origin incoming.epub (served from the app's private storage).
    let incoming = null;
    try { incoming = new URLSearchParams(location.search); } catch {}
    if (incoming && incoming.get("incoming") === "1") {
      try {
        toast("正在打开传入的 EPUB…", 4000);
        const res = await fetch("incoming.epub", { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const buf = await res.arrayBuffer();
        const name = incoming.get("name") || "book.epub";
        try { history.replaceState(null, "", location.pathname); } catch {}
        await openEpubArrayBuffer(buf, name, { lastModified: Date.now() });
        return;
      } catch (e) {
        toast("打开传入的 EPUB 失败：" + (e && e.message ? e.message : e), 5000);
      }
    }
    // try last book from library
    try {
      const lastId = store.get("lastBookId", "");
      if (lastId) {
        const rec = await IDB.get(lastId);
        if (rec) {
          const buf = rec.data instanceof ArrayBuffer ? rec.data : (rec.data && rec.data.buffer ? rec.data.buffer : rec.data);
          const data = await parseEpub(buf, rec.fileName);
          renderBook(data, { id: rec.id });
          current.posKey = "pos:" + rec.id;
          requestAnimationFrame(() => window.scrollTo(0, store.get("pos:" + rec.id, 0) || 0));
          return;
        }
      }
    } catch (e) { console.warn("restore failed", e); }
    refreshWelcome();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();

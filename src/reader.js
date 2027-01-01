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
    initNotes();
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
    // 2) clone the page. Prefer the untouched snapshot taken at boot: Chrome's
    // built-in page translation rewrites text nodes and injects <font>/<link>/
    // tooltip nodes into the live DOM, and none of that belongs in an export.
    const doc = (pristineDoc ? pristineDoc.cloneNode(true) : document.documentElement.cloneNode(true));
    // strip any Google-Translate leftovers (defensive: also covers old exports)
    doc.querySelectorAll("#goog-gt-tt, .skiptranslate, iframe.goog-te-banner-frame, iframe[id^='goog'], #goog-gt-vt, .goog-te-balloon-frame").forEach((n) => n.remove());
    doc.querySelectorAll("head link[href*='translate_http'], head link[href*='translate.googleapis']").forEach((n) => n.remove());
    doc.querySelectorAll("font[dir='auto']").forEach((f) => { const pn = f.parentNode; if (!pn) return; while (f.firstChild) pn.insertBefore(f.firstChild, f); pn.removeChild(f); });
    doc.querySelectorAll("html .translated-ltr, html .translated-rtl").forEach((n) => n.classList.remove("translated-ltr", "translated-rtl"));
    doc.classList.remove("translated-ltr", "translated-rtl");
    if (origDocLang) doc.setAttribute("lang", origDocLang);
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
    // notes drawer / toolbar state must not leak into the exported page
    const np = q("#notes-panel"); if (np) np.setAttribute("hidden", "");
    const nl = q("#notes-list"); if (nl) nl.innerHTML = "";
    const tb = q("#hl-toolbar"); if (tb) tb.setAttribute("hidden", "");
    const nc = q("#notes-count"); if (nc) nc.textContent = "";
    const nf = q("#notes-fab-count"); if (nf) nf.textContent = "";
    const ns = q("#notes-summary"); if (ns) ns.textContent = "";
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
      // Remove the old embedded book / notes if any
      doc.querySelectorAll("#embedded-book, #embedded-notes").forEach((n) => n.remove());
      const script = doc.ownerDocument.createElement("script");
      script.id = "embedded-book";
      script.type = "application/json";
      script.textContent = json;
      doc.querySelector("body").appendChild(script);
      // snapshot of highlights & notes (current book only)
      if (notes.length) {
        const ns = doc.ownerDocument.createElement("script");
        ns.id = "embedded-notes";
        ns.type = "application/json";
        ns.textContent = JSON.stringify(notes).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
        doc.querySelector("body").appendChild(ns);
      }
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
    // Notes/highlights embedded by a previous "Download self-contained HTML"
    try {
      const ne = document.getElementById("embedded-notes");
      if (ne) { const arr = JSON.parse(ne.textContent || "[]"); if (Array.isArray(arr)) pendingEmbeddedNotes = arr; }
    } catch (e) { console.warn("embedded notes invalid", e); }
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

  /* ───────────────────────── reading notes & yellow highlights ─────────────────────────
     Highlights are anchored in a translation-independent way. Every leaf block
     (p / li / heading / …) gets a stable data-wr-u index which survives Chrome's
     built-in page translation (it rewrites text nodes, but keeps element
     attributes and any <mark> wrapper). A highlight stores, for each covered
     block, a character range plus the text the reader saw; when the page gets
     translated we learn the translated wording (seg.tr) from the surviving
     <mark> so the highlight can be re-anchored after reload / re-translation. */
  let notes = [];
  let notesKey = "";
  let notesUnits = [];
  let notesOrig = [];
  let notesObserver = null;
  let notesRootObserver = null;
  let notesMuting = false;
  let notesEditingId = null;
  let pendingEmbeddedNotes = null;
  let notesTimer = 0;
  let pendingHlRange = null;
  let cmdDrag = false;           // Cmd(⌘)+drag in progress → auto-highlight on mouseup
  let cmdClickGuard = false;     // ignore only the click that directly follows a Cmd-drag highlight
  let pristineDoc = null;
  let origDocLang = "";

  const BLOCK_SEL = "p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th,dd,dt,figcaption,pre,div,section,article,aside,header,footer,nav,figure,ul,ol,table,tr,dl,address,main";

  function notesBookKey() {
    if (!current) return "notes:none";
    const d = current.data || {}, m = d.meta || {};
    const sig = [m.title || "", m.author || "", (d.chapters || []).length, String(d.fileName || "").replace(/\.[^.]+$/, "")].join("|");
    return "notes:" + hashString(sig);
  }
  function saveNotes() { if (notesKey) store.set(notesKey, notes); }
  function notesSourceUrl() {
    const saved = notesKey ? store.get(notesKey + ":source", "") : "";
    if (saved) return String(saved);
    const ms = current && current.data && current.data.meta ? String(current.data.meta.source || "") : "";
    return /^https?:\/\//i.test(ms) ? ms : "";
  }
  function setNotesSourceUrl(v) {
    if (!notesKey) return;
    v = String(v || "").trim();
    if (v && !/^https?:\/\//i.test(v)) { toast("来源链接需要以 http:// 或 https:// 开头"); return; }
    if (v) store.set(notesKey + ":source", v); else store.del(notesKey + ":source");
    toast(v ? "已保存来源链接" : "已清空来源链接");
  }
  function findNote(id) { for (const h of notes) if (h.id === id) return h; return null; }

  function quietNotes(fn) {
    notesMuting = true;
    try { return fn(); }
    finally {
      try { if (notesObserver) notesObserver.takeRecords(); } catch (e) {}
      try { if (notesRootObserver) notesRootObserver.takeRecords(); } catch (e) {}
      notesMuting = false;
    }
  }

  function annotateUnits() {
    notesUnits = [];
    notesOrig = [];
    chapterEls.forEach((sec) => {
      const blocks = Array.from(sec.querySelectorAll(BLOCK_SEL)).filter((el) => {
        const txt = el.textContent;
        if (!txt || !txt.trim()) return false;
        if (!el.querySelector(BLOCK_SEL)) return true;
        // mixed content (direct text + nested blocks): still make it a unit
        return Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.data.trim());
      });
      blocks.forEach((el, i) => el.setAttribute("data-wr-u", String(i)));
      notesUnits.push(blocks);
      notesOrig.push(blocks.map((el) => el.textContent || ""));
    });
  }

  function unwrapMark(m) {
    const parent = m.parentNode;
    if (!parent) return;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    parent.removeChild(m);
  }
  function clearMarks() { $$("#book-content mark.wr-hl").forEach(unwrapMark); }

  function rangeFromOffsets(unit, start, end) {
    const w = document.createTreeWalker(unit, NodeFilter.SHOW_TEXT);
    let pos = 0, n, sr = null, er = null;
    while ((n = w.nextNode())) {
      const len = n.data.length;
      if (!sr && start < pos + len) sr = [n, start - pos];
      if (!er && end <= pos + len) { er = [n, end - pos]; break; }
      pos += len;
    }
    if (!sr || !er) return null;
    const r = document.createRange();
    try {
      r.setStart(sr[0], clamp(sr[1], 0, sr[0].data.length));
      r.setEnd(er[0], clamp(er[1], 0, er[0].data.length));
    } catch (e) { return null; }
    if (r.collapsed) return null;
    return r;
  }

  function wrapRange(range, hid, segIdx) {
    const root = range.commonAncestorContainer;
    const scope = root.nodeType === 3 ? root.parentNode : root;
    if (!scope) return;
    const w = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    const items = [];
    let n;
    while ((n = w.nextNode())) {
      let inter = false;
      try { inter = range.intersectsNode(n); } catch (e) { inter = false; }
      if (!inter) continue;
      const s = n === range.startContainer ? range.startOffset : 0;
      const e = n === range.endContainer ? range.endOffset : n.data.length;
      if (e > s) items.push({ node: n, s: s, e: e });
    }
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (!it.node.isConnected) continue;
      if (it.node.parentElement && it.node.parentElement.closest("mark.wr-hl")) continue;
      const r = document.createRange();
      try { r.setStart(it.node, it.s); r.setEnd(it.node, it.e); } catch (e) { continue; }
      const m = document.createElement("mark");
      m.className = "wr-hl";
      m.setAttribute("data-wr-hl", hid);
      m.setAttribute("data-wr-seg", String(segIdx));
      try { r.surroundContents(m); } catch (e) { /* range crosses nodes: skip this piece */ }
    }
  }


  /* Map a translated-text range back to the original wording. Sentence
     boundaries are aligned first (Chrome translates sentence by sentence), then
     character proportion inside the aligned sentence; the result is snapped to
     English word boundaries so the marked span stays a meaningful phrase. */
  function sentSpans(str) {
    const out = []; const re = /[.!?…。！？]+["'”’)\]]*\s*/g; let m, last = 0;
    while ((m = re.exec(str))) {
      const end = m.index + m[0].length;
      if (end <= last) continue;
      out.push([last, end]); last = end;
    }
    if (last < str.length) out.push([last, str.length]);
    return out.length ? out : [[0, str.length]];
  }
  function mapToOriginal(orig, text, s, e) {
    if (!orig || !orig.length) return [s, e];
    if (orig === text) return [s, e];
    const ts = sentSpans(text), os = sentSpans(orig);
    let a = -1, b = -1;
    if (ts.length === os.length && ts.length > 1) {
      for (let i = 0; i < ts.length; i++) {
        if (a < 0 && s < ts[i][1]) a = i;
        if (e > ts[i][0]) b = i;
      }
      if (a >= 0 && b >= a) {
        const ts0 = ts[a], os0 = os[a], ts1 = ts[b], os1 = os[b];
        const f = (x, t0, t1) => (x - t0[0]) / Math.max(1, t0[1] - t0[0]);
        const oa = Math.floor(os0[0] + f(s, ts0, ts1) * (os0[1] - os0[0]));
        const ob = Math.ceil(os1[0] + f(e, ts1, ts1) * (os1[1] - os1[0]));
        return wordSnap(orig, oa, ob);
      }
    }
    const ratio = orig.length / Math.max(1, text.length);
    return wordSnap(orig, Math.round(s * ratio), Math.round(e * ratio));
  }
  function wordSnap(orig, os, oe) {
    os = clamp(os, 0, Math.max(0, orig.length - 1));
    oe = clamp(oe, os + 1, orig.length);
    const isW = (ch) => ch && /[A-Za-z0-9\u00C0-\u024F]/.test(ch);
    if (os > 0 && isW(orig[os]) && isW(orig[os - 1])) {
      let k = os; while (k > 0 && isW(orig[k - 1])) k--;
      os = k;
    }
    if (oe < orig.length && isW(orig[oe - 1]) && isW(orig[oe])) {
      let k = oe; while (k < orig.length && isW(orig[k])) k++;
      oe = k;
    }
    if (oe <= os) oe = Math.min(orig.length, os + 1);
    return [os, oe];
  }

  function resolveSegRange(h, seg) {
    const units = notesUnits[h.chapterIndex] || [];
    const unit = units[seg.u];
    if (!unit || !unit.isConnected) return null;
    const cur = unit.textContent || "";
    if (!cur) return null;
    const origArr = notesOrig[h.chapterIndex] || [];
    const isTranslated = origArr[seg.u] != null && origArr[seg.u] !== cur;
    const exp = seg.len ? (seg.s / seg.len) * cur.length : seg.s;
    const locate = (needle) => {
      if (!needle) return -1;
      let from = 0, at, best = -1, bestD = Infinity;
      while ((at = cur.indexOf(needle, from)) >= 0) {
        const d = Math.abs(at - exp);
        if (d < bestD) { bestD = d; best = at; }
        from = at + Math.max(1, needle.length);
      }
      return best;
    };
    // Prefer the wording that matches the language currently in the DOM:
    //  - original text (quote) before translation, translated text (tr) after it.
    //  - a highlight created while translated only knows its translated wording
    //    (quote is empty) and is painted once the page is translated again.
    let at = -1, len = 0;
    const order = isTranslated ? [seg.tr, seg.quote] : [seg.quote, seg.tr];
    for (const needle of order) {
      if (!needle) continue;
      at = locate(needle);
      if (at >= 0) { len = needle.length; break; }
    }
    let s, e;
    if (at >= 0) { s = at; e = at + len; }
    else {
      if (!seg.len) return null;
      // A highlight created while the page was translated only knows the
      // translated wording. If the page is currently untranslated, fall back
      // to a proportional range in the original block (approximate) instead
      // of losing the highlight; as soon as the page is translated again the
      // exact "tr" wording is found above and the exact range is restored.
      const scale = cur.length / seg.len;
      s = Math.round(seg.s * scale); e = Math.round(seg.e * scale);
      if (e <= s) e = Math.min(cur.length, s + 1);
    }
    s = clamp(s, 0, cur.length); e = clamp(e, 0, cur.length);
    if (e <= s) return null;
    return rangeFromOffsets(unit, s, e);
  }

  function paintHighlight(h) {
    if (!h || !Array.isArray(h.segs)) return;
    for (let i = 0; i < h.segs.length; i++) {
      const range = resolveSegRange(h, h.segs[i]);
      if (range) wrapRange(range, h.id, i);
    }
  }

  function harvestMarks() {
    const groups = new Map();
    $$("#book-content mark.wr-hl").forEach((m) => {
      const hid = m.getAttribute("data-wr-hl");
      const si = Number(m.getAttribute("data-wr-seg") || 0);
      const key = hid + "\u0000" + si;
      if (!groups.has(key)) groups.set(key, { hid: hid, si: si, text: "" });
      groups.get(key).text += m.textContent;
    });
    let changed = false;
    groups.forEach((g) => {
      const h = findNote(g.hid);
      if (!h) return;
      const seg = h.segs[g.si];
      if (!seg) return;
      const txt = g.text;
      if (!txt || txt === seg.quote || txt === seg.tr) return;
      // only learn "tr" while the block is actually showing translated text
      const origArr = notesOrig[h.chapterIndex] || [];
      const unit = (notesUnits[h.chapterIndex] || [])[g.si] || null;
      const unitText = unit ? (unit.textContent || "") : "";
      const translatedNow = origArr[g.si] != null && origArr[g.si] !== unitText;
      if (translatedNow) { seg.tr = txt; changed = true; }
    });
    if (changed) saveNotes();
  }

  function paintAll() {
    harvestMarks();
    clearMarks();
    notes.forEach((h) => paintHighlight(h));
    harvestMarks();
  }

  function scheduleNotesSync(delay) {
    clearTimeout(notesTimer);
    notesTimer = setTimeout(() => {
      if (!current || notesMuting) return;
      try { quietNotes(() => { harvestMarks(); ensurePainted(); }); }
      catch (e) { console.warn("notes sync", e); }
    }, delay || 380);
  }

  function ensurePainted() {
    const have = new Set();
    $$("#book-content mark.wr-hl").forEach((m) => have.add(m.getAttribute("data-wr-hl")));
    notes.forEach((h) => { if (!have.has(h.id)) paintHighlight(h); });
  }

  /* capture a DOM selection range as translation-independent highlight data */
  function captureSelection(range) {
    if (!range) return null;
    try {
      const secOf = (node) => {
        const el = node.nodeType === 1 ? node : node.parentElement;
        return el && el.closest ? el.closest("section.chapter") : null;
      };
      const sc = secOf(range.startContainer), ec = secOf(range.endContainer);
      if (!sc || sc !== ec) return null;
      const ci = chapterEls.indexOf(sc);
      if (ci < 0) return null;
      const raw = String(range.toString() || "");
      if (!raw.trim()) return null;
      const units = notesUnits[ci] || [];
      if (!units.length) return null;
      const w = document.createTreeWalker(sc, NodeFilter.SHOW_TEXT);
      const byUnit = new Map();
      let n;
      while ((n = w.nextNode())) {
        let inter = false;
        try { inter = range.intersectsNode(n); } catch (e) { inter = false; }
        if (!inter) continue;
        let s = 0, e = n.data.length;
        if (n === range.startContainer) s = range.startOffset;
        if (n === range.endContainer) e = range.endOffset;
        if (e <= s) continue;
        const pel = n.parentElement;
        if (!pel) continue;
        const unit = pel.closest("[data-wr-u]");
        if (!unit || !sc.contains(unit)) continue;
        const ui = Number(unit.getAttribute("data-wr-u"));
        const rr = document.createRange();
        rr.setStart(unit, 0); rr.setEnd(n, s);
        const startOff = rr.toString().length;
        const item = byUnit.get(ui) || { s: Infinity, e: -Infinity };
        item.s = Math.min(item.s, startOff);
        item.e = Math.max(item.e, startOff + (e - s));
        byUnit.set(ui, item);
      }
      if (!byUnit.size) return null;
      const segs = [];
      Array.from(byUnit.keys()).sort((a, b) => a - b).forEach((ui) => {
        const unit = units[ui];
        const text = unit.textContent || "";
        const it = byUnit.get(ui);
        const s = clamp(it.s, 0, text.length), e = clamp(it.e, 0, text.length);
        if (e <= s) return;
        const origArr = notesOrig[ci] || [];
        const orig = origArr[ui];
        const translated = orig != null && orig !== text;
        let quote;
        if (translated) {
          // The reader selected translated words. Remember them as "tr", and
          // map the selection back to the original wording (sentence-aligned,
          // word-snapped) so the highlight is anchored to the source text. On
          // reload the page shows the original, we re-mark that span, and
          // Chrome's own translation of the marked span shows it translated
          // again. Chrome keeps <mark> while translating.
          const mm = mapToOriginal(orig, text, s, e);
          quote = orig.slice(mm[0], mm[1]);
        } else {
          quote = text.slice(s, e);
        }
        segs.push({ u: ui, s: s, e: e, len: text.length, quote: quote, tr: translated ? text.slice(s, e) : "" });
      });
      if (!segs.length) return null;
      const quote = raw.replace(/\s+/g, " ").trim();
      return { chapterIndex: ci, chapterId: sc.id || "", segs: segs, quote: quote, lang: document.documentElement.lang || "" };
    } catch (err) { console.warn("captureSelection", err); return null; }
  }

  function createHighlight(range, wantNote) {
    const cap = captureSelection(range);
    if (!cap) { toast("请先在正文里选中一段文字"); return null; }
    let overlap = false;
    $$("#book-content mark.wr-hl").forEach((m) => { if (!overlap && range.intersectsNode(m)) overlap = true; });
    if (overlap) { toast("这段文字已经有高亮了 — 点击黄色文字可写笔记或删除"); return null; }
    const now = Date.now();
    const h = {
      id: "h" + now.toString(36) + Math.random().toString(36).slice(2, 6),
      chapterIndex: cap.chapterIndex, chapterId: cap.chapterId,
      segs: cap.segs, quote: cap.quote, lang: cap.lang, note: "",
      createdAt: now, updatedAt: now,
    };
    notes.push(h);
    saveNotes();
    quietNotes(() => { paintHighlight(h); harvestMarks(); });
    renderNotesPanel();
    updateNotesBadges();
    if (wantNote) openNotesPanel(h.id, true);
    else toast("已高亮 · 点击黄色文字可写笔记");
    return h;
  }

  function updateNotesBadges() {
    const n = notes.length ? String(notes.length) : "";
    for (const id of ["#notes-count", "#notes-fab-count"]) { const el = $(id); if (el) el.textContent = n; }
  }

  function noteCardHtml(h) {
    const editing = notesEditingId === h.id;
    const date = mdDate(h.createdAt);
    let inner = '<p class="wr-note-quote" data-goto="' + esc(h.id) + '" title="点击跳转到正文">' + esc(h.quote) + "</p>";
    const trText = (h.segs || []).map((sg) => sg.tr || "").join("").replace(/\s+/g, " ").trim();
    if (trText && trText !== String(h.quote || "").replace(/\s+/g, " ").trim()) inner += '<div class="wr-note-tr">译文：' + esc(trText) + "</div>";
    if (editing) {
      inner += '<div class="wr-note-edit"><textarea id="note-edit-' + esc(h.id) + '" placeholder="写下你的想法…">' + esc(h.note || "") + "</textarea>" +
        '<div class="wr-note-actions"><button type="button" data-save="' + esc(h.id) + '">保存</button><button type="button" data-cancel="' + esc(h.id) + '">取消</button></div></div>';
    } else {
      if (h.note) inner += '<div class="wr-note-text">' + esc(h.note) + "</div>";
      inner += '<div class="wr-note-meta"><span>' + esc(date) + (h.updatedAt && h.updatedAt !== h.createdAt ? " · 已编辑" : "") + '</span><span class="wr-note-actions">' +
        '<button type="button" data-edit="' + esc(h.id) + '">' + (h.note ? "编辑" : "写笔记") + '</button>' +
        '<button type="button" data-del="' + esc(h.id) + '">删除</button></span></div>';
    }
    return '<div class="wr-note-card' + (editing ? " is-active" : "") + '" data-note="' + esc(h.id) + '">' + inner + "</div>";
  }

  function renderNotesPanel() {
    const list = $("#notes-list");
    if (!list) return;
    const summary = $("#notes-summary");
    if (summary) {
      const withNote = notes.filter((h) => h.note && h.note.trim()).length;
      summary.textContent = notes.length ? (notes.length + " 处高亮 · " + withNote + " 条笔记 · 仅保存在本机") : "";
    }
    if (!notes.length) {
      list.innerHTML = '<div class="wr-notes-empty">还没有高亮或笔记。<br><br>在正文里选中一段文字，点击浮出的「🟨 高亮」或「📝 写笔记」。<br><br>Mac 上也可以按住 <b>⌘ Cmd</b> 用鼠标拖选正文 — 松开鼠标即自动黄色高亮。<br><br>高亮与笔记保存在本机浏览器，并随「Download self-contained HTML」一起导出。</div>';
      return;
    }
    const groups = new Map();
    notes.forEach((h) => {
      const k = Number(h.chapterIndex) || 0;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(h);
    });
    let html = "";
    Array.from(groups.keys()).sort((a, b) => a - b).forEach((ci) => {
      const ch = (current.data.chapters || [])[ci] || {};
      html += '<div class="wr-notes-group-title">' + esc(ch.title || ("Chapter " + (ci + 1))) + "</div>";
      groups.get(ci).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).forEach((h) => { html += noteCardHtml(h); });
    });
    list.innerHTML = html;
  }

  function openNotesPanel(focusId, edit) {
    const p = $("#notes-panel");
    if (!p) return;
    notesEditingId = edit ? (focusId || notesEditingId) : null;
    p.hidden = false;
    renderNotesPanel();
    if (focusId) {
      const card = p.querySelector('[data-note="' + focusId + '"]');
      if (card) { try { card.scrollIntoView({ block: "nearest" }); } catch (e) {} }
      const ta = p.querySelector("textarea");
      if (ta) { ta.focus(); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) {} }
    }
  }
  function closeNotesPanel() { const p = $("#notes-panel"); if (p) p.hidden = true; notesEditingId = null; }
  function toggleNotesPanel() { const p = $("#notes-panel"); if (p && p.hidden) openNotesPanel(); else closeNotesPanel(); }

  function saveNoteText(id, text) {
    const h = findNote(id);
    if (!h) return;
    h.note = String(text == null ? "" : text).replace(/^\s+|\s+$/g, "");
    h.updatedAt = Date.now();
    notesEditingId = null;
    saveNotes();
    renderNotesPanel();
    toast(h.note ? "笔记已保存" : "已清空笔记文字");
  }

  function deleteNote(id) {
    const i = notes.findIndex((x) => x.id === id);
    if (i < 0) return;
    notes.splice(i, 1);
    saveNotes();
    quietNotes(() => { $$('#book-content mark.wr-hl[data-wr-hl="' + id + '"]').forEach(unwrapMark); });
    if (notesEditingId === id) notesEditingId = null;
    renderNotesPanel();
    updateNotesBadges();
    toast("已删除这处高亮与笔记");
  }

  function jumpToHighlight(id) {
    const marks = $$('#book-content mark.wr-hl[data-wr-hl="' + id + '"]');
    if (!marks.length) { toast("找不到这处高亮的正文位置"); return; }
    if (window.innerWidth <= 900) closeNotesPanel();
    const y = marks[0].getBoundingClientRect().top + window.scrollY - window.innerHeight * 0.35;
    window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
    marks.forEach((x) => x.classList.add("is-active"));
    setTimeout(() => marks.forEach((x) => x.classList.remove("is-active")), 2200);
  }

  function showHlToolbar(range) {
    const tb = $("#hl-toolbar");
    if (!tb) return;
    const r = range.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) { hideHlToolbar(); return; }
    tb.hidden = false;
    const w = tb.offsetWidth || 180, h = tb.offsetHeight || 36;
    let left = r.left + r.width / 2 - w / 2;
    let top = r.top - h - 8;
    if (top < 8) top = r.bottom + 8;
    left = clamp(left, 8, Math.max(8, window.innerWidth - w - 8));
    top = clamp(top, 8, Math.max(8, window.innerHeight - h - 8));
    tb.style.left = Math.round(left) + "px";
    tb.style.top = Math.round(top) + "px";
  }
  function hideHlToolbar() {
    const tb = $("#hl-toolbar");
    if (tb) tb.hidden = true;
    pendingHlRange = null;
  }

  function evalSelection() {
    if (!current || !chapterEls.length) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) { hideHlToolbar(); return; }
    const an = sel.anchorNode;
    const ae = an && (an.nodeType === 1 ? an : an.parentElement);
    if (ae && ae.closest && ae.closest("#hl-toolbar")) return;
    const range = sel.getRangeAt(0);
    const cap = captureSelection(range);
    if (!cap) { hideHlToolbar(); return; }
    pendingHlRange = range.cloneRange();
    showHlToolbar(range);
  }

  /* Cmd(⌘) + mouse drag over body text: no toolbar click needed — the
     selection becomes a yellow highlight the moment the mouse is released.
     (macOS Cmd; Ctrl on Windows/Linux where Ctrl-drag selects text.) */
  function isCmdAutoKey(e) {
    if (e.metaKey) return true;
    const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || "");
    return !mac && e.ctrlKey;
  }
  function cmdDragStart(e) {
    cmdClickGuard = false;
    if (e.button !== 0 || !isCmdAutoKey(e)) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest("#notes-panel, #hl-toolbar, #modal-backdrop, .vector-header, .vector-main-menu")) return;
    if (!t.closest("#book-content section.chapter")) return;
    // Cmd+click on an existing yellow mark = open its note (not a drag).
    // Leave it to the normal click handler, which opens the notes drawer.
    if (t.closest("mark.wr-hl")) return;
    cmdDrag = true;
  }
  function cmdDragEnd(e) {
    if (!cmdDrag) return;
    cmdDrag = false;
    // Only a real drag that produced a non-collapsed body selection counts.
    setTimeout(() => {
      if (!current || !chapterEls.length) return;
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || sel.isCollapsed) return;
      const an = sel.anchorNode, fn = sel.focusNode;
      const ae = an && (an.nodeType === 1 ? an : an.parentElement);
      if (!ae || !ae.closest || !ae.closest("#book-content section.chapter")) return;
      const fe = fn && (fn.nodeType === 1 ? fn : fn.parentElement);
      if (!fe || !fe.closest || !fe.closest("#book-content section.chapter")) return;
      const range = sel.getRangeAt(0);
      if (!range.toString().trim()) return;
      hideHlToolbar();
      const h = createHighlight(range, false);
      if (h) {
        cmdClickGuard = true;   // the trailing click must not open the note editor
        try { sel.removeAllRanges(); } catch (err) {}
      }
    }, 0);
  }

  function applyToolbarHighlight(wantNote) {
    const range = pendingHlRange ? pendingHlRange.cloneRange() : null;
    hideHlToolbar();
    if (!range) { toast("请先选中一段文字"); return; }
    const h = createHighlight(range, wantNote);
    if (h) { try { const s = window.getSelection(); if (s) s.removeAllRanges(); } catch (e) {} }
  }

  /* ── Obsidian Web Card Markdown (callout format of the obsidian-web-card plugin) ── */
  function mdDate(ts) {
    const d = new Date(ts || Date.now());
    const p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }
  function mdYaml(s) {
    return '"' + String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ") + '"';
  }
  function mdSafe(s) {
    return String(s == null ? "" : s).replace(/\[/g, "\\[").replace(/\]/g, "\\]").replace(/\(/g, "\\(").replace(/\)/g, "\\)").replace(/\n{3,}/g, "\n\n").trim();
  }
  function mdQuoteLines(s) { return String(s).split(/\r?\n/).map((l) => "> " + l).join("\n"); }

  /* The quote written to Obsidian: always the original-language wording. A
     highlight made while the page was translated only knows the translated
     words (h.quote); its segs.quote holds the mapped original span. */
  function noteOriginalQuote(h) {
    const q = (h.segs || []).map((sg) => sg.quote || "").join("");
    if (q && q.trim()) return q.replace(/\s+/g, " ").trim();
    return String(h.quote || "").replace(/\s+/g, " ").trim();
  }

  function notesToMarkdown() {
    if (!current) return "";
    const d = current.data || {}, meta = d.meta || {};
    const title = meta.title || "读书笔记";
    const today = mdDate(Date.now());
    let out = "---\n";
    out += "title: " + mdYaml(title + " — 读书笔记") + "\n";
    out += "book: " + mdYaml(title) + "\n";
    if (meta.author) out += "author: " + mdYaml(meta.author) + "\n";
    const srcUrl = notesSourceUrl();
    if (srcUrl) out += "source: " + mdYaml(srcUrl) + "\n";
    out += "date: " + today + "\n";
    out += "tags:\n  - WikiReader\n  - 读书笔记\n";
    out += "---\n\n";
    out += "# " + title + " · 读书笔记\n\n";
    out += "*WikiReader 导出 · " + notes.length + " 张 Web Card · " + today + "*\n\n";
    const byChapter = new Map();
    notes.forEach((h) => {
      const k = Number(h.chapterIndex) || 0;
      if (!byChapter.has(k)) byChapter.set(k, []);
      byChapter.get(k).push(h);
    });
    Array.from(byChapter.keys()).sort((a, b) => a - b).forEach((ci) => {
      const ch = (d.chapters || [])[ci] || {};
      out += "## " + (ch.title || ("Chapter " + (ci + 1))) + "\n\n";
      byChapter.get(ci).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).forEach((h) => {
        out += "> [!quote]+ " + title + "\n";
        out += mdQuoteLines(mdSafe(noteOriginalQuote(h))) + "\n";
        if (h.note && h.note.trim()) {
          out += ">\n";
          out += mdQuoteLines("**笔记：** " + h.note.trim()) + "\n";
        }
        out += ">\n";
        let link = title;
        if (srcUrl) {
          let disp = srcUrl;
          try { const u = new URL(srcUrl); let p = u.pathname + u.search; if (p.length > 25) p = p.slice(0, 22) + "…"; disp = u.hostname + p; } catch (e) {}
          link = "[" + disp + "](" + srcUrl + ")";
        }
        out += "> — *来源：" + link + "*  ·  " + mdDate(h.createdAt) + "\n\n";
      });
    });
    return out;
  }

  function exportNotesMarkdown() {
    if (!current) { toast("先打开一本书"); return; }
    if (!notes.length) { toast("还没有可导出的高亮或笔记"); return; }
    const md = notesToMarkdown();
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const name = (data_title(current.data.meta.title) || "book") + "-wikireader-notes.md";
    if (downloadBlob(blob, name) === true) return;
    toast("已导出 Obsidian Web Card 笔记：" + name + "（" + notes.length + " 张卡片）", 5000);
  }

  async function copyNotesMarkdown() {
    if (!current || !notes.length) { toast("还没有可复制的笔记"); return; }
    const md = notesToMarkdown();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(md); toast("已复制 Markdown — 可直接粘贴进 Obsidian"); return; }
    } catch (e) { /* fall through */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = md; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
      toast("已复制 Markdown — 可直接粘贴进 Obsidian");
    } catch (e) { toast("复制失败：" + (e && e.message ? e.message : e)); }
  }

  function wireNotes() {
    const bind = (sel, fn) => { const el = $(sel); if (el) el.addEventListener("click", (e) => { e.preventDefault(); fn(e); }); };
    bind("#btn-notes-top", () => toggleNotesPanel());
    bind("#btn-notes-sticky", () => toggleNotesPanel());
    bind("#btn-notes-fab", () => toggleNotesPanel());
    bind("#menu-notes", () => openNotesPanel());
    bind("#menu-export-md", () => exportNotesMarkdown());
    bind("#notes-close", () => closeNotesPanel());
    bind("#notes-export-md", () => exportNotesMarkdown());
    bind("#notes-copy-md", () => copyNotesMarkdown());
    bind("#notes-src-save", () => { const inp = $("#notes-src-url"); setNotesSourceUrl(inp ? inp.value : ""); });
    const srcInput = $("#notes-src-url");
    if (srcInput) srcInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); setNotesSourceUrl(srcInput.value); } });
    for (const id of ["#hl-btn-mark", "#hl-btn-note"]) {
      const b = $(id); if (!b) continue;
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });
      b.addEventListener("click", () => applyToolbarHighlight(id === "#hl-btn-note"));
    }
    const list = $("#notes-list");
    if (list) {
      list.addEventListener("click", (e) => {
        const b = e.target.closest ? e.target.closest("button") : null;
        if (b) {
          if (b.hasAttribute("data-edit")) {
            notesEditingId = b.getAttribute("data-edit"); renderNotesPanel();
            const ta = $("#notes-list textarea"); if (ta) { ta.focus(); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (err) {} }
            return;
          }
          if (b.hasAttribute("data-save")) { const ta = $("#notes-list textarea"); saveNoteText(b.getAttribute("data-save"), ta ? ta.value : ""); return; }
          if (b.hasAttribute("data-cancel")) { notesEditingId = null; renderNotesPanel(); return; }
          if (b.hasAttribute("data-del")) { deleteNote(b.getAttribute("data-del")); return; }
        }
        const q = e.target.closest ? e.target.closest("[data-goto]") : null;
        if (q) jumpToHighlight(q.getAttribute("data-goto"));
      });
      list.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.target.tagName === "TEXTAREA") {
          e.preventDefault();
          const card = e.target.closest("[data-note]");
          if (card) saveNoteText(card.getAttribute("data-note"), e.target.value);
        }
      });
    }
    const content = $("#book-content");
    if (content) {
      content.addEventListener("click", (e) => {
        if (cmdClickGuard) { cmdClickGuard = false; return; }   // click that ends a ⌘-drag highlight
        const m = e.target.closest ? e.target.closest("mark.wr-hl") : null;
        if (!m) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && String(sel).trim()) return;
        openNotesPanel(m.getAttribute("data-wr-hl"), true);
      });
      content.addEventListener("mousedown", cmdDragStart, true);
      content.addEventListener("mouseup", cmdDragEnd, true);
      window.addEventListener("mouseup", () => { if (cmdDrag) cmdDragEnd(); });   // released outside the article: still highlight
      content.addEventListener("mouseup", () => setTimeout(evalSelection, 10));
      content.addEventListener("touchend", () => setTimeout(evalSelection, 300));
    }
    document.addEventListener("keyup", (e) => { if (e.shiftKey) setTimeout(evalSelection, 10); });
    window.addEventListener("scroll", () => { const tb = $("#hl-toolbar"); if (tb && !tb.hidden && pendingHlRange) showHlToolbar(pendingHlRange); }, { passive: true });
    window.addEventListener("resize", () => hideHlToolbar());
    document.addEventListener("mousedown", (e) => {
      const tb = $("#hl-toolbar");
      if (tb && !tb.hidden && !(e.target.closest && (e.target.closest("#hl-toolbar") || e.target.closest("#book-content")))) hideHlToolbar();
    });
  }

  function initNotes() {
    if (notesObserver) { notesObserver.disconnect(); notesObserver = null; }
    if (notesRootObserver) { notesRootObserver.disconnect(); notesRootObserver = null; }
    notesEditingId = null;
    pendingHlRange = null;
    notesOrig = [];
    if (!current) { notes = []; notesKey = ""; return; }
    notesKey = notesBookKey();
    const saved = store.get(notesKey, null);
    const embedded = Array.isArray(pendingEmbeddedNotes) ? pendingEmbeddedNotes : null;
    pendingEmbeddedNotes = null;
    if (Array.isArray(saved) && embedded) {
      // merge by id; the newer copy wins (an exported HTML carries a snapshot
      // of the notes, the browser storage may hold newer edits)
      const byId = new Map();
      saved.forEach((h) => { if (h && h.id) byId.set(h.id, h); });
      embedded.forEach((h) => {
        if (!h || !h.id) return;
        const old = byId.get(h.id);
        if (!old || (h.updatedAt || 0) > (old.updatedAt || 0)) byId.set(h.id, h);
      });
      notes = Array.from(byId.values());
    } else if (Array.isArray(saved)) notes = saved;
    else if (embedded) notes = embedded;
    else notes = [];
    notes = notes.filter((h) => h && typeof h.id === "string" && Array.isArray(h.segs) && h.segs.length).map((h) => {
      h.chapterIndex = Number(h.chapterIndex) || 0;
      h.quote = String(h.quote || "");
      h.note = String(h.note || "");
      h.createdAt = h.createdAt || Date.now();
      h.updatedAt = h.updatedAt || h.createdAt;
      h.segs = h.segs.filter((s) => s && Number.isFinite(Number(s.u))).map((s) => ({
        u: Number(s.u), s: Number(s.s) || 0, e: Number(s.e) || 0, len: Number(s.len) || 0,
        quote: String(s.quote || ""), tr: String(s.tr || ""),
      }));
      return h;
    }).filter((h) => h.segs.length);
    if (!Array.isArray(saved) && notes.length) saveNotes();
    annotateUnits();
    quietNotes(() => { paintAll(); });
    renderNotesPanel();
    updateNotesBadges();
    const srcInput = $("#notes-src-url");
    if (srcInput) srcInput.value = notesSourceUrl();
    const content = $("#book-content");
    if (content) {
      notesObserver = new MutationObserver(() => { if (!notesMuting) scheduleNotesSync(380); });
      notesObserver.observe(content, { subtree: true, childList: true, characterData: true });
    }
    notesRootObserver = new MutationObserver(() => { if (!notesMuting) scheduleNotesSync(380); });
    notesRootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "lang"] });
  }

  /* ───────────────────────── UI wiring ───────────────────────── */
  function closeMobileSidebar() { $(".mw-page-container").classList.remove("sidebar-open"); $("#btn-menu").setAttribute("aria-expanded", "false"); }

  function wire() {
    applyPrefs();
    wireNotes();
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
      if (e.key === "Escape") { closeModal(); $("#search-results").hidden = true; closeMobileSidebar(); $("#toc-panel").hidden = true; hideHlToolbar(); closeNotesPanel(); return; }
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
    // Keep an untouched copy of the static page: Chrome's built-in page
    // translation rewrites text nodes and injects <font>/<link>/tooltip nodes,
    // so standalone exports are built from this pristine clone instead.
    try { origDocLang = document.documentElement.getAttribute("lang") || ""; pristineDoc = document.documentElement.cloneNode(true); } catch (e) { pristineDoc = null; }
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

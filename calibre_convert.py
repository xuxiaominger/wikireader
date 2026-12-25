#!/usr/bin/env python3
"""Offline EPUB -> WikiReader HTML converter built on Calibre (GPL-3.0) + a
small post-processor that re-skins the Calibre output into a single continuous
Wikipedia-style HTML page.

Pipeline (all local, no network):
  1. `ebook-convert book.epub work.htmlz --debug-pipeline work-debug`
       Calibre parses the EPUB (OPF, spine, TOC, images, CSS), normalizes the
       markup and produces processed/OEBPS/*.xhtml + processed/stylesheet.css
       + processed/toc.ncx + processed/content.opf.
  2. `python3 calibre_to_wikireader.py work.htmlz work-debug dist/out.html`
       - reads the Calibre HTMLZ (index.html + images/ + style.css + metadata.opf)
       - splits the continuous document into sections at Calibre's NCX anchors
         (falling back to heading heuristics for books without a usable TOC)
       - scopes the Calibre-generated CSS under `.calibre-body` and neutralises
         its absolute colours so the Wikipedia dark/light theme wins
       - inlines every image as a data: URL
       - embeds metadata + chapters as JSON into the WikiReader single-file app
"""
import argparse
import base64
import html as htmlmod
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import warnings
import zipfile

warnings.filterwarnings("ignore")

try:
    from bs4 import BeautifulSoup, NavigableString, Tag
except ImportError:  # pragma: no cover
    sys.stderr.write("需要 beautifulsoup4：pip3 install beautifulsoup4 lxml\n")
    raise

ROOT = os.path.dirname(os.path.abspath(__file__))


def find_calibre():
    for c in (shutil.which("ebook-convert"),
              "/Applications/calibre.app/Contents/MacOS/ebook-convert"):
        if c and os.path.exists(c):
            return c
    return None


def run_calibre(epub, htmlz, debug_dir, chapter_xpath=None, extra=None):
    exe = find_calibre()
    if not exe:
        raise SystemExit("未找到 ebook-convert。请先安装 Calibre（macOS: brew install --cask calibre）。")
    cmd = [exe, epub, htmlz, "--debug-pipeline", debug_dir]
    if chapter_xpath:
        cmd += ["--chapter", chapter_xpath]
    if extra:
        cmd += extra
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if not os.path.exists(htmlz):
        sys.stderr.write(p.stdout[-3000:])
        raise SystemExit("Calibre 转换失败")


def parse_ncx(debug_dir):
    """Return list of {label, path, frag, depth} from Calibre's processed toc.ncx."""
    path = os.path.join(debug_dir, "processed", "toc.ncx")
    if not os.path.exists(path):
        return []
    import xml.etree.ElementTree as ET
    tree = ET.parse(path)
    ns = {"n": "http://www.daisy.org/z3986/2005/ncx/"}
    out = []

    def walk(el, depth):
        for p in el.findall("n:navPoint", ns):
            lbl_el = p.find("n:navLabel/n:text", ns)
            src_el = p.find("n:content", ns)
            if lbl_el is not None and src_el is not None:
                src = src_el.get("src", "")
                if "#" in src:
                    f, frag = src.split("#", 1)
                else:
                    f, frag = src, ""
                out.append({"label": (lbl_el.text or "").strip(), "path": f.replace("OEBPS/", ""), "frag": frag, "depth": depth})
            walk(p, depth + 1)

    nm = tree.find(".//n:navMap", ns)
    if nm is not None:
        walk(nm, 0)
    return out


def parse_opf(debug_dir):
    """Parse metadata + manifest/spine from Calibre processed content.opf."""
    path = os.path.join(debug_dir, "processed", "content.opf")
    import xml.etree.ElementTree as ET
    tree = ET.parse(path)
    root = tree.getroot()

    def lname(el):
        return el.tag.split("}")[-1]

    def text_of(name):
        for el in root.iter():
            if lname(el) == name:
                return (el.text or "").strip()
        return ""

    meta = {
        "title": text_of("title"), "author": text_of("creator"),
        "language": text_of("language"), "publisher": text_of("publisher"),
        "rights": text_of("rights"), "date": text_of("date"),
        "description": re.sub(r"<[^>]+>", "", text_of("description"))[:500],
        "source": text_of("identifier"),
    }
    manifest = {}
    spine = []
    for el in root.iter():
        if lname(el) == "item":
            manifest[el.get("id")] = el.get("href", "")
        elif lname(el) == "itemref":
            spine.append(el.get("idref"))
    return meta, manifest, spine


def css_scope(css):
    """Scope Calibre CSS under .calibre-body and neutralise absolute colours."""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    # drop @page and other at-rules (paged media doesn't apply to continuous scroll)
    css = re.sub(r"@[a-z-]+[^{;]*\{(?:[^{}]*|\{[^{}]*\})*\}", "", css)
    out = []
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sel, body = m.group(1).strip(), m.group(2).strip()
        if not sel or not body:
            continue
        props = []
        for decl in body.split(";"):
            if ":" not in decl:
                continue
            k, v = decl.split(":", 1)
            k, v = k.strip().lower(), v.strip()
            if not k or not v:
                continue
            # let the Wikipedia theme control text colours & backgrounds
            if k in ("color", "background", "background-color"):
                if v in ("white", "#fff", "#ffffff", "rgb(255,255,255)", "rgb(255, 255, 255)"):
                    continue
                if k == "color" and v in ("black", "#000", "#000000", "rgb(0,0,0)"):
                    continue
            if k in ("page-break-before", "page-break-after", "page-break-inside"):
                continue
            props.append(f"{k}:{v}")
        if not props:
            continue
        for one in sel.split(","):
            one = one.strip()
            if not one:
                continue
            out.append(f".calibre-body {one}{{{';'.join(props)}}}")
    return "\n".join(out)


def data_url(path):
    mt = mimetypes.guess_type(path)[0] or "application/octet-stream"
    with open(path, "rb") as f:
        return "data:" + mt + ";base64," + base64.b64encode(f.read()).decode()


def norm_text(s):
    return re.sub(r"\s+", " ", s or "").strip()


def norm_path(p):
    p = (p or "").replace("\\", "/")
    p = re.sub(r"^\./", "", p)
    return p.replace("OEBPS/", "", 1) if p.startswith("OEBPS/") else p


def validate_epub(path):
    """Return a user-facing error message if *path* is not a usable EPUB."""
    try:
        with open(path, "rb") as f:
            head = f.read(2048)
    except OSError as ex:
        return "无法读取文件：%s" % ex
    if not zipfile.is_zipfile(path):
        sample = head.decode("utf-8", "replace")
        if "<html" in sample.lower() or "<!doctype html" in sample.lower() or "<?xml" in sample:
            m = re.search(r"<title[^>]*>(.*?)</title>", sample, re.S | re.I)
            title = norm_text(re.sub(r"<[^>]+>", "", m.group(1)))[:80] if m else ""
            return ("上传的文件不是 EPUB，而是一页 HTML/XML%s。这通常是因为下载时源站返回了错误页"
                    "（例如 503 Backend.max_conn reached），文件并没有真正下载成功。"
                    "请重新下载完整的 .epub 后再转换。") % ("（" + title + "）" if title else "")
        return ("上传的文件不是有效的 EPUB（不是 ZIP 压缩包，文件头为 %r）。请确认选中的是 .epub 文件。"
                % head[:8])
    try:
        with zipfile.ZipFile(path) as z:
            names = set(z.namelist())
    except zipfile.BadZipFile:
        return "上传的文件不是有效的 EPUB：ZIP 压缩包已损坏（可能是下载不完整）。请重新下载后再转换。"
    if "META-INF/container.xml" not in names:
        return "这个 ZIP 不是 EPUB：缺少 META-INF/container.xml。"
    return None


def file_toc_entries(body, ncx, spine_files, title_hint=""):
    """Build TOC anchors for EPUBs whose NCX entries only point at spine files.

    Calibre's HTMLZ renames ids to ``calibre_link-N`` and merges the spine
    into top-level blocks; the ``#fragment`` ids kept in Calibre's processed
    NCX no longer exist in the merged document.  Many magazines (e.g. The New
    Yorker) ship an NCX without fragments at all.  Map each NCX entry to its
    top-level block, then prefer a matching heading / TOC-link target / title
    text inside or just before that block.
    """
    blocks = [c for c in body.children if isinstance(c, Tag)]
    if len(blocks) < 2 or len(blocks) != len(spine_files):
        return []
    if sum(1 for e in ncx if not e.get("frag")) < 2:
        return []

    owner = {}
    for bi, blk in enumerate(blocks):
        owner[id(blk)] = bi
        for el in blk.find_all(True):
            owner[id(el)] = bi
    order = {id(el): i for i, el in enumerate(body.find_all(True))}
    id_elems = {}
    for el in body.find_all(id=True):
        id_elems.setdefault(el["id"], el)

    # TOC links inside the content: link text -> [(source block, target id)]
    links = {}
    for a in body.find_all("a", href=True):
        href = a.get("href") or ""
        if href.startswith("#") and len(href) > 1:
            txt = norm_text(a.get_text(" ", strip=True))
            if txt:
                links.setdefault(txt, []).append((owner.get(id(a), 0), href[1:]))

    file_index = {}
    for i, f in enumerate(spine_files):
        file_index.setdefault(norm_path(f), i)

    def heading_match(label, target_bi, low_bi, after_pos):
        for bi in range(min(target_bi, len(blocks) - 1), max(low_bi, 0) - 1, -1):
            for h in blocks[bi].find_all(["h1", "h2", "h3", "h4", "h5", "h6"]):
                if norm_text(h.get_text(" ", strip=True)) == label and order.get(id(h), -1) > after_pos:
                    return h
        return None

    def text_match(blk, label, after_pos):
        for el in blk.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "blockquote", "div"]):
            if el.name == "div" and el.find(["p", "div", "ul", "ol", "table", "li", "blockquote"]):
                continue
            if norm_text(el.get_text(" ", strip=True)) == label and order.get(id(el), -1) > after_pos:
                return el
        return None

    entries = []
    prev_pos = -1
    prev_bi = 0
    root = norm_text(title_hint)
    for idx, e in enumerate(ncx):
        label = norm_text(e.get("label"))
        if not label:
            continue
        # First NCX entry is often the book/issue title pointing at the first
        # content file; keeping it would hide the real first section.
        if idx == 0 and len(ncx) > 1 and root and label == root:
            continue
        target_bi = file_index.get(norm_path(e.get("path")))
        if target_bi is None:
            continue

        cand = None
        frag = e.get("frag") or ""
        if frag and frag in id_elems:
            el = id_elems[frag]
            if order.get(id(el), -1) > prev_pos:
                cand = el
        if cand is None:
            cand = heading_match(label, target_bi, min(prev_bi, target_bi), prev_pos)
        if cand is None:
            for _src, tid in links.get(label, []):
                el = id_elems.get(tid)
                if el is None:
                    continue
                if owner.get(id(el), -1) == target_bi and order.get(id(el), -1) > prev_pos:
                    cand = el
                    break
        if cand is None:
            cand = text_match(blocks[target_bi], label, prev_pos)
        if cand is None:
            cand = blocks[target_bi]

        pos = order.get(id(cand), -1)
        if pos <= prev_pos:
            bp = order.get(id(blocks[target_bi]), -1)
            if bp > prev_pos:
                cand, pos = blocks[target_bi], bp
            else:
                continue
        entries.append({"label": e["label"], "el": cand, "depth": e["depth"]})
        prev_pos = pos
        prev_bi = owner.get(id(cand), target_bi)
    return entries if len(entries) >= 2 else []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("epub")
    ap.add_argument("out_html")
    ap.add_argument("--workdir", default=None)
    ap.add_argument("--chapter-xpath", default=None)
    ap.add_argument("--keep-work", action="store_true")
    ap.add_argument("--title", default=None)
    args = ap.parse_args()

    problem = validate_epub(args.epub)
    if problem:
        sys.stderr.write("EPUB 校验失败：" + problem + "\n")
        raise SystemExit(2)

    work = args.workdir or tempfile.mkdtemp(prefix="wikireader-calibre-")
    os.makedirs(work, exist_ok=True)
    htmlz = os.path.join(work, "book.htmlz")
    debug = os.path.join(work, "debug")
    print("1/3 Calibre: EPUB → HTMLZ …")
    run_calibre(args.epub, htmlz, debug, args.chapter_xpath)

    print("2/3 post-process: HTMLZ → WikiReader continuous article …")
    z = zipfile.ZipFile(htmlz)
    names = z.namelist()
    idx_name = next((n for n in names if n.lower() == "index.html"), None)
    if not idx_name:
        raise SystemExit("Calibre 输出中缺少 index.html")
    raw_html = z.read(idx_name).decode("utf-8", "replace")
    style_css = z.read("style.css").decode("utf-8", "replace") if "style.css" in names else ""

    # extract images to temp dir for inlining
    img_dir = os.path.join(work, "images")
    os.makedirs(img_dir, exist_ok=True)
    for n in names:
        if n.startswith("images/") and not n.endswith("/"):
            dst = os.path.join(img_dir, os.path.basename(n))
            with open(dst, "wb") as f:
                f.write(z.read(n))

    soup = BeautifulSoup(raw_html, "lxml")
    body = soup.body or soup
    # remove scripts/styles/links
    for sel in ("script", "style", "link"):
        for n in body.find_all(sel):
            n.decompose()
    # Calibre wraps the cover in an SVG page; the infobox already shows the cover,
    # so drop the duplicate cover page (also avoids its grey background).
    for n in body.select(".x-ebookmaker-coverpage, .x-ebookmaker-cover"):
        n.decompose()

    # inline images relative to the HTMLZ root
    for img in body.find_all("img"):
        src = img.get("src") or ""
        fn = os.path.basename(src)
        p = os.path.join(img_dir, fn)
        if os.path.exists(p):
            img["src"] = data_url(p)
            img["loading"] = "lazy"
        else:
            img.decompose()
    # SVG <image href> if any
    for im in body.find_all("image"):
        href = im.get("href") or im.get("{http://www.w3.org/1999/xlink}href") or ""
        fn = os.path.basename(href)
        p = os.path.join(img_dir, fn)
        if os.path.exists(p):
            im["href"] = data_url(p)
            im["{http://www.w3.org/1999/xlink}href"] = data_url(p)

    # ── Build sections from Calibre NCX anchors ──
    ncx = parse_ncx(debug)
    # map element ids to the first TOC entry that uses them
    # find all elements with id, in document order
    id_elems = {}
    for el in body.find_all(id=True):
        id_elems.setdefault(el["id"], el)
    entries = []
    seen = set()
    for e in ncx:
        frag = e["frag"]
        if not frag:
            continue
        el = id_elems.get(frag)
        if el is None or frag in seen:
            continue
        seen.add(frag)
        entries.append({"label": e["label"], "el": el, "depth": e["depth"]})
    # keep only anchors that actually occur in the document order; sort by position
    order = {}
    for i, el in enumerate(body.find_all(True)):
        order[id(el)] = i
    entries.sort(key=lambda e: order.get(id(e["el"]), 0))

    # Calibre's NCX for Gutenberg books often includes front-matter entries; keep all.
    if len(entries) < 2 and len(ncx) >= 2:
        # NCX that targets whole spine files (no #fragments) — e.g. The New Yorker,
        # or Calibre-merged books whose original ids were renamed to calibre_link-N.
        meta, manifest, spine_ids = parse_opf(debug)
        spine = [manifest.get(i, "") for i in spine_ids]
        entries = file_toc_entries(body, ncx, [s for s in spine if s], meta.get("title", ""))

    if len(entries) < 2:
        # fall back: split at headings that look like chapter headings
        candidates = []
        for h in body.find_all(["h1", "h2", "h3"]):
            txt = h.get_text(" ", strip=True)
            if not txt:
                continue
            if re.match(r"^(chapter|CHAPTER|第[一二三四五六七八九十百零〇0-9]+[章节回卷部篇]|卷[一二三四五六七八九十0-9]+|Letter\s+\d+|Part\s+\d+)", txt):
                candidates.append(h)
        # many Chinese EPUBs (and some converted books) mark chapter titles as a
        # short <p> ending with 第X (e.g. 學而第一 / 為政第二) instead of a heading.
        if len(candidates) < 2:
            cn_chapter = re.compile(r"^[^\n]{1,14}第[一二三四五六七八九十百零〇0-9]+$")
            for p in body.find_all(["p", "div"]):
                if p.find(["p", "div", "table"]):
                    continue
                txt = p.get_text(" ", strip=True)
                if txt and cn_chapter.match(txt):
                    candidates.append(p)
        entries = [{"label": h.get_text(" ", strip=True)[:100], "el": h, "depth": 0} for h in candidates]

    # Split the document into chunks, each starting at an anchor element.
    # Anchors may be nested (e.g. 20 chapter <p>s inside one wrapper <div>), so we
    # walk recursively: when a container holds several anchors we split its children.
    anchor_ids = {id(a["el"]) for a in entries}
    label_by_id = {id(a["el"]): a["label"] for a in entries}
    depth_by_id = {id(a["el"]): a["depth"] for a in entries}

    def contains_anchor(node):
        if not isinstance(node, Tag):
            return False
        if id(node) in anchor_ids:
            return True
        return node.find(lambda t: id(t) in anchor_ids) is not None

    def count_anchors(node):
        if not isinstance(node, Tag):
            return 0
        n = 1 if id(node) in anchor_ids else 0
        return n + sum(count_anchors(c) for c in node.children if isinstance(c, Tag))

    chunks = []  # list of {"label", "nodes", "depth"}
    lead = []    # content before the first anchor (cover, copyright, TOC …)

    def walk(container):
        for child in list(container.children):
            if isinstance(child, NavigableString):
                if str(child).strip():
                    if chunks:
                        chunks[-1]["nodes"].append(str(child))
                    else:
                        lead.append(str(child))
                continue
            if not isinstance(child, Tag):
                continue
            if id(child) in anchor_ids:
                chunks.append({"label": label_by_id[id(child)], "nodes": [child], "depth": depth_by_id[id(child)]})
            elif contains_anchor(child) and count_anchors(child) > 0:
                # several anchors inside this wrapper: descend to split it
                # keep the wrapper's own attributes for each part? simpler: descend.
                walk(child)
            elif chunks:
                chunks[-1]["nodes"].append(child)
            else:
                lead.append(child)

    walk(body)

    # Keep pages before the first TOC anchor (cover, copyright page, contents …)
    # instead of silently dropping them.
    if chunks and lead:
        lead_html = "".join(str(n) for n in lead)
        lead_soup = BeautifulSoup(lead_html, "lxml")
        lead_text = lead_soup.get_text(" ", strip=True)
        has_text = bool(lead_text)
        has_media = bool(lead_soup.find(["img", "svg", "picture"]))
        # Project Gutenberg header/footer boilerplate is not part of the book.
        boilerplate = "project gutenberg" in lead_text.lower()
        if (has_text or has_media) and not boilerplate:
            cjk = bool(re.search(r"[\u3400-\u9fff]", lead_text))
            mostly_links = len(lead_soup.find_all("a")) >= 4 and len(lead_text) < 1500
            if mostly_links:
                label = "目录" if cjk else "Contents"
            else:
                label = "扉页与目录" if cjk else "Front Matter"
            chunks.insert(0, {
                "label": label,
                "nodes": lead, "depth": 0,
            })

    if not chunks:
        chapters = [{"title": (args.title or "Book"), "html": "".join(str(c) for c in body.children)}]
        toc = [{"label": chapters[0]["title"], "targetId": "ch-0", "depth": 0, "chapterIndex": 0}]
    else:
        chapters = []
        toc = []
        for c in chunks:
            chapters.append({"title": (c["label"] or "Section")[:120], "html": "".join(str(n) for n in c["nodes"])})
            toc.append({"label": (c["label"] or "Section")[:120], "targetId": "ch-" + str(len(chapters) - 1),
                        "depth": min(c["depth"], 4), "chapterIndex": len(chapters) - 1})

    # renumber chapter ids & prefix element ids so anchors don't collide across chapters
    for i, ch in enumerate(chapters):
        ch["id"] = "ch-" + str(i)
        frag = BeautifulSoup(ch["html"], "lxml")
        root = frag.body or frag
        for el in root.find_all(id=True):
            el["id"] = "ch-" + str(i) + "-" + el["id"]
        # internal links: #foo → #ch-i-foo ; other files → best effort
        for a in root.find_all("a", href=True):
            href = a["href"]
            if href.startswith("#"):
                a["href"] = "#ch-" + str(i) + "-" + href[1:]
            elif href.startswith("http"):
                a["target"] = "_blank"
                a["rel"] = "noopener noreferrer"
            else:
                a["href"] = "#"
        ch["html"] = str(root)

    # TOC target ids may need prefix if the anchor id was inside a chapter
    # In our split, the first element of the chapter has the anchor id; it was prefixed.
    # Re-map toc targets by matching label to chapter index.
    for t in toc:
        t["targetId"] = "ch-" + str(t["chapterIndex"])

    # metadata: prefer Calibre's metadata.opf
    meta = {"title": args.title or "", "author": "", "language": "", "rights": "", "publisher": "", "date": "", "description": ""}
    if "metadata.opf" in names:
        try:
            import xml.etree.ElementTree as ET
            mroot = ET.fromstring(z.read("metadata.opf"))
            for el in mroot.iter():
                ln = el.tag.split("}")[-1]
                t = (el.text or "").strip()
                if ln == "title" and t and not meta["title"]:
                    meta["title"] = t
                elif ln == "creator" and t and not meta["author"]:
                    meta["author"] = t
                elif ln == "language" and t and not meta["language"]:
                    meta["language"] = t
                elif ln == "rights" and t and not meta["rights"]:
                    meta["rights"] = t
                elif ln == "publisher" and t and not meta["publisher"]:
                    meta["publisher"] = t
                elif ln == "date" and t and not meta["date"]:
                    meta["date"] = t
                elif ln == "description" and t and not meta["description"]:
                    meta["description"] = re.sub(r"<[^>]+>", "", t)[:500]
        except Exception as ex:
            print("metadata parse:", ex)
    if not meta["title"]:
        meta["title"] = os.path.splitext(os.path.basename(args.epub))[0]
    # Calibre rewrites dc:language to the UI locale; prefer the original EPUB metadata.
    try:
        with zipfile.ZipFile(args.epub) as ez:
            cont = ez.read("META-INF/container.xml").decode("utf-8", "replace")
            m = re.search(r'full-path="([^"]+)"', cont)
            if m:
                opf_raw = ez.read(m.group(1)).decode("utf-8", "replace")
                lm = re.search(r"<dc:language[^>]*>([^<]+)</dc:language>", opf_raw)
                if lm:
                    meta["language"] = lm.group(1).strip()
    except Exception:
        pass
    # trim ISO timestamps to plain dates
    if meta.get("date"):
        meta["date"] = re.sub(r"T.*$", "", meta["date"])[:10]
    # Calibre-generated magazines often leave the stock "calibre" creator and
    # publisher; don't show those as if they were the author/publisher.
    if (meta.get("author") or "").strip().lower() == "calibre":
        meta["author"] = ""
    if (meta.get("publisher") or "").strip().lower() == "calibre":
        meta["publisher"] = ""

    # cover from HTMLZ cover.jpg if present
    cover_data = ""
    if "cover.jpg" in names:
        cover_data = "data:image/jpeg;base64," + base64.b64encode(z.read("cover.jpg")).decode()

    scoped_css = css_scope(style_css)
    print("   chapters:", len(chapters), "| toc:", len(toc), "| css rules:", scoped_css.count("{"))

    # load the WikiReader app shell (dist/wikireader-app.html) and inject everything
    app_path = os.path.join(ROOT, "dist", "wikireader-app.html")
    app = open(app_path, encoding="utf-8").read()
    # remove any previous embedded book / calibre assets
    app = re.sub(r'<script id="embedded-book"[^>]*>.*?</script>', "", app, flags=re.S)
    app = re.sub(r'<style id="calibre-css">.*?</style>', "", app, flags=re.S)

    payload = {"meta": meta, "chapters": chapters, "toc": toc, "coverData": cover_data,
               "fileName": os.path.basename(args.epub), "size": os.path.getsize(args.epub),
               "calibre": True}
    payload_json = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")
    style_tag = '<style id="calibre-css">\n.calibre-body{--x:0}\n' + scoped_css + "\n</style>"
    book_tag = '<script id="embedded-book" type="application/json">' + payload_json + "</script>"
    if "</body>" in app:
        app = app.replace("</body>", style_tag + "\n" + book_tag + "\n</body>", 1)
    else:
        app += style_tag + book_tag

    os.makedirs(os.path.dirname(os.path.abspath(args.out_html)), exist_ok=True)
    with open(args.out_html, "w", encoding="utf-8") as f:
        f.write(app)
    print("3/3 wrote", args.out_html, os.path.getsize(args.out_html), "bytes")
    if not args.keep_work:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()

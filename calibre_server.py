#!/usr/bin/env python3
"""WikiReader 离线转换服务（Calibre 引擎）— 本地网页版。

为什么需要它：某些手机浏览器 / 内置 WebView / 预览器里 <input type=file>
被禁用或无法弹出选择器，纯前端转换器就“点不开”。本服务把转换放到本机
（Mac）用开源 Calibre 的 ebook-convert 完成，浏览器里只需要一个普通的
HTML 表单（或直接输入本机路径），任何浏览器都能用；转换结果仍是
WikiReader 的单文件离线 HTML，下载后在手机上断网也能读。

用法：
    python3 calibre_server.py                # 默认 0.0.0.0:8788，自动打开浏览器
    python3 calibre_server.py --port 8788 --host 0.0.0.0
    python3 calibre_server.py --no-open

页面：
    /            上传 EPUB / 输入本机路径 / 一键转换示例书
    /convert     POST 表单（multipart: epub 文件 或 path 字段）
    /demo        转换示例书《爱丽丝梦游仙境》
    /result/<id> 在浏览器中打开转换结果（连续阅读）
    /download/<id> 下载单文件离线 HTML
"""
import argparse
import html
import io
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import webbrowser
from email.parser import BytesParser
from email.policy import default as email_policy_default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)
from calibre_convert import validate_epub  # noqa: E402

CONVERTER = os.path.join(ROOT, "calibre_convert.py")
SAMPLE = os.path.join(ROOT, "samples", "pg11-images.epub")
WORK_ROOT = tempfile.mkdtemp(prefix="wikireader-jobs-")
RESULTS = {}          # id -> {"title", "file", "size", "created"}
LOCK = threading.Lock()
MAX_UPLOAD = 400 * 1024 * 1024

PAGE_HEAD = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WikiReader 离线转换器 · Calibre</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#101418;color:#eaecf0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.6}
.wrap{max-width:760px;margin:0 auto;padding:26px 16px 60px}
header{display:flex;align-items:center;gap:10px;border-bottom:1px solid #2c3540;padding-bottom:14px;margin-bottom:22px}
header img{width:40px;height:40px}
header .wm{font-family:Georgia,"Times New Roman",serif;font-size:24px;letter-spacing:.5px}
header .sub{color:#a2a9b1;font-size:12px}
h1{font-family:Georgia,"Times New Roman","Noto Serif SC",serif;font-weight:400;font-size:28px;margin:6px 0 6px}
.lede{color:#a2a9b1;margin:0 0 22px}
.card{background:#161b22;border:1px solid #2c3540;border-left:4px solid #3366cc;border-radius:3px;padding:18px 16px;margin:16px 0}
.card h2{font-size:16px;margin:0 0 10px}
label.file{display:block;border:2px dashed #3a4654;border-radius:4px;padding:22px 14px;text-align:center;cursor:pointer;background:#101418;margin:10px 0}
label.file:hover{border-color:#6e9ef7}
label.file input{display:block;margin:10px auto 0;font-size:15px;color:#eaecf0;max-width:100%}
.btn{display:inline-block;background:#3366cc;color:#fff;border:0;border-radius:3px;padding:11px 20px;font-size:15px;cursor:pointer;text-decoration:none;margin:6px 8px 6px 0}
.btn:hover{background:#2a4b8d}
.btn.sec{background:#272d36;border:1px solid #3a4654}
input[type=text]{width:100%;box-sizing:border-box;background:#101418;color:#eaecf0;border:1px solid #3a4654;border-radius:3px;padding:10px 12px;font-size:15px}
.small{color:#a2a9b1;font-size:13px}
.ok{color:#6ee7a8}.err{color:#fca5a5;background:#3b1d1d;border:1px solid #7f1d1d;padding:10px 12px;border-radius:3px;white-space:pre-wrap;word-break:break-word}
code{background:#1b222c;padding:1px 5px;border-radius:3px;font-size:13px}
ul{padding-left:20px}
</style></head><body><div class="wrap">
<header><img src="/globe.png" alt=""><div><div class="wm">WIKI<span style="font-size:19px;margin-left:2px">READER</span></div><div class="sub">offline EPUB converter · powered by Calibre (GPL-3.0)</div></div></header>
"""

PAGE_TAIL = """<p class="small">转换在本机完成（Calibre ebook-convert），文件不会上传到互联网。转换结果是单个 HTML 文件，手机/电脑断网也能阅读。</p>
</div></body></html>"""


def page(title, body):
    return (PAGE_HEAD + "<h1>" + html.escape(title) + "</h1>" + body + PAGE_TAIL).encode("utf-8")


def index_html():
    body = """
<p class="lede">用开源 <b>Calibre</b> 引擎把 EPUB 转成维基百科风格的连续长文；下载单个 HTML 文件后，断网也能在手机或电脑的 Chrome 里从第一页读到最后。</p>

<div class="card">
<h2>① 选择 EPUB 文件并转换</h2>
<form method="post" action="/convert" enctype="multipart/form-data">
<label class="file">点击选择 EPUB 文件（或把文件拖到这里）
<input type="file" name="epub" accept=".epub,application/epub+zip">
</label>
<button class="btn" type="submit">开始转换（Calibre）</button>
</form>
</div>

<div class="card">
<h2>② 或者：直接填 Mac 上的文件路径</h2>
<form method="post" action="/convert" enctype="application/x-www-form-urlencoded">
<input type="text" name="path" placeholder="/Users/xuxiaoming/Downloads/你的书.epub" autocomplete="off">
<div style="margin-top:10px"><button class="btn sec" type="submit">转换这个路径</button></div>
</form>
<p class="small">适合浏览器不允许弹出文件选择器的环境：先在 Finder 里找到 EPUB，右键「拷贝为路径名称」，粘贴到这里。</p>
</div>

<div class="card">
<h2>③ 没带书？先试试示例书</h2>
<a class="btn sec" href="/demo">用《爱丽丝梦游仙境》演示</a>
</div>

<p class="small">本机地址：<code id="url"></code>　·　同一 Wi-Fi 下的手机用浏览器打开这个地址，也能上传手机里的 EPUB。</p>
<script>document.getElementById('url').textContent=location.origin;</script>
"""
    return page("WikiReader 离线转换器", body)


def result_html(job):
    title = html.escape(job["title"])
    rid = job["id"]
    size = job["size"]
    return page("转换完成：" + job["title"], f"""
<div class="card">
<h2 class="ok">✓ 已用 Calibre 转换完成</h2>
<p><b>{title}</b>　·　{size / 1024:.0f} KB　·　单文件连续长文</p>
<p><a class="btn" href="/result/{rid}" target="_blank" rel="noopener">在浏览器中打开阅读</a>
<a class="btn sec" href="/download/{rid}">下载离线 HTML</a></p>
<p class="small">下载后得到 <code>{html.escape(job['download_name'])}</code>。手机端在「下载」里用 Chrome 打开这个文件即可离线阅读；也可以分享/存储到「文件」再打开。</p>
</div>
<p><a class="btn sec" href="/">转换另一本 EPUB</a></p>
""")


def multipart_fields(handler):
    """Parse multipart/form-data with the stdlib (no cgi dependency on version)."""
    ctype = handler.headers.get("Content-Type", "")
    length = int(handler.headers.get("Content-Length", "0") or 0)
    if length <= 0 or length > MAX_UPLOAD:
        raise ValueError("文件为空或超过大小限制")
    body = handler.rfile.read(length)
    msg = BytesParser(policy=email_policy_default).parsebytes(
        b"Content-Type: " + ctype.encode("utf-8", "replace") + b"\r\nMIME-Version: 1.0\r\n\r\n" + body
    )
    fields = {}
    if msg.is_multipart():
        for part in msg.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if not name:
                continue
            data = part.get_payload(decode=True) or b""
            fields[name] = {
                "filename": part.get_filename(),
                "data": data,
                "value": data.decode("utf-8", "replace"),
            }
    return fields


def run_conversion(epub_path, original_name):
    """Run calibre_convert.py, return job dict."""
    problem = validate_epub(epub_path)
    if problem:
        raise ValueError(problem)
    job_id = secrets.token_hex(6)
    job_dir = os.path.join(WORK_ROOT, job_id)
    os.makedirs(job_dir, exist_ok=True)
    out_html = os.path.join(job_dir, "book.html")
    cmd = [sys.executable, CONVERTER, epub_path, out_html]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=1800)
    if not os.path.exists(out_html):
        detail = ((p.stderr or "") + "\n" + (p.stdout or "")).strip()
        raise RuntimeError("Calibre 转换失败：\n" + detail[-2500:])
    # read title from the generated payload
    title = original_name
    try:
        with open(out_html, encoding="utf-8") as f:
            txt = f.read()
        m = re.search(r'<script id="embedded-book" type="application/json">(.*?)</script>', txt, re.S)
        if m:
            payload = json.loads(m.group(1).replace("<\\/", "</"))
            title = payload.get("meta", {}).get("title") or title
    except Exception:
        pass
    safe = re.sub(r'[\\/:*?"<>|\r\n]+', "", title).strip()[:60] or "book"
    job = {"id": job_id, "title": title, "file": out_html, "size": os.path.getsize(out_html),
           "download_name": safe + "-wikireader-offline.html", "created": time.time()}
    with LOCK:
        RESULTS[job_id] = job
    return job


class Handler(BaseHTTPRequestHandler):
    server_version = "WikiReaderCalibre/1.0"

    def log_message(self, fmt, *args):
        sys.stdout.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))
        sys.stdout.flush()

    def send_bytes(self, data, code=200, ctype="text/html; charset=utf-8", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def redirect(self, to):
        self.send_response(303)
        self.send_header("Location", to)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path in ("/", "/index.html"):
            return self.send_bytes(index_html())
        if path == "/globe.png":
            with open(os.path.join(ROOT, "assets-wiki-globe.png"), "rb") as f:
                return self.send_bytes(f.read(), ctype="image/png")
        if path == "/favicon.ico":
            return self.send_bytes(b"", 204, "image/x-icon")
        if path == "/demo":
            try:
                job = run_conversion(SAMPLE, "pg11-images.epub")
                return self.redirect("/done/" + job["id"])
            except Exception as ex:
                return self.send_bytes(page("转换失败", '<div class="err">' + html.escape(str(ex)) + "</div>"), 500)
        if path.startswith("/done/"):
            job_id = path.rsplit("/", 1)[-1]
            with LOCK:
                job = RESULTS.get(job_id)
            if not job or not os.path.exists(job["file"]):
                return self.send_bytes(page("找不到结果", "<p>结果已过期，请重新转换。</p>"), 404)
            return self.send_bytes(result_html(job))
        if path.startswith("/result/") or path.startswith("/download/"):
            job_id = path.rsplit("/", 1)[-1]
            with LOCK:
                job = RESULTS.get(job_id)
            if not job or not os.path.exists(job["file"]):
                return self.send_bytes(page("找不到结果", "<p>结果已过期，请重新转换。</p>"), 404)
            if path.startswith("/result/"):
                with open(job["file"], "rb") as f:
                    data = f.read()
                return self.send_bytes(data, ctype="text/html; charset=utf-8")
            with open(job["file"], "rb") as f:
                data = f.read()
            quoted = urllib.parse.quote(job["download_name"])
            return self.send_bytes(data, ctype="text/html; charset=utf-8", extra={
                "Content-Disposition": "attachment; filename=\"wikireader-offline.html\"; filename*=UTF-8''" + quoted,
            })
        return self.send_bytes(page("404", "<p>没有这个页面。</p>"), 404)

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path != "/convert":
            return self.send_bytes(page("404", ""), 404)
        try:
            ctype = self.headers.get("Content-Type", "")
            if ctype.startswith("multipart/form-data"):
                fields = multipart_fields(self)
                part = fields.get("epub")
                if not part or not part["data"]:
                    raise ValueError("没有收到 EPUB 文件")
                name = part.get("filename") or "book.epub"
                if not name.lower().endswith(".epub"):
                    # still try, but warn name
                    name += ".epub"
                job_dir = os.path.join(WORK_ROOT, secrets.token_hex(6))
                os.makedirs(job_dir, exist_ok=True)
                safe_name = os.path.basename(name).replace("/", "_").replace("\\", "_")
                tmp = os.path.join(job_dir, safe_name)
                with open(tmp, "wb") as f:
                    f.write(part["data"])
                problem = validate_epub(tmp)
                if problem:
                    raise ValueError(problem)
                job = run_conversion(tmp, safe_name)
                return self.redirect("/done/" + job["id"])
            else:
                length = int(self.headers.get("Content-Length", "0") or 0)
                raw = self.rfile.read(length).decode("utf-8", "replace")
                form = urllib.parse.parse_qs(raw)
                p = (form.get("path") or [""])[0].strip().strip('"').strip("'")
                if not p:
                    raise ValueError("请填写 EPUB 的完整路径")
                p = os.path.expanduser(p)
                if not os.path.isfile(p):
                    raise ValueError("找不到文件：" + p)
                if not p.lower().endswith(".epub"):
                    raise ValueError("这不是 .epub 文件：" + p)
                problem = validate_epub(p)
                if problem:
                    raise ValueError(problem)
                job = run_conversion(p, os.path.basename(p))
                return self.redirect("/done/" + job["id"])
        except Exception as ex:
            traceback.print_exc()
            return self.send_bytes(page("转换失败", '<div class="err">' + html.escape(str(ex)) + "</div><p><a class=\"btn sec\" href=\"/\">返回重试</a></p>"), 500)



def detect_lan_ip():
    """Prefer a real Wi-Fi/Ethernet 192.168.x / 10.x address over VPN utun."""
    import socket
    candidates = []
    try:
        out = subprocess.run(["ifconfig"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout
        for m in re.finditer(r"inet (\d+\.\d+\.\d+\.\d+)", out):
            ip = m.group(1)
            if ip.startswith("127.") or ip.startswith("198.18."):
                continue
            candidates.append(ip)
    except Exception:
        pass
    for ip in candidates:
        if ip.startswith("192.168.") or ip.startswith("10."):
            return ip
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8788)
    ap.add_argument("--no-open", action="store_true")
    args = ap.parse_args()

    # locate calibre early, give a clear message
    for c in (shutil.which("ebook-convert"), "/Applications/calibre.app/Contents/MacOS/ebook-convert"):
        if c and os.path.exists(c):
            os.environ["PATH"] = os.path.dirname(c) + os.pathsep + os.environ.get("PATH", "")
            break

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    lan_ip = detect_lan_ip()
    print("=" * 62)
    print("WikiReader 离线转换器（Calibre 引擎）已启动")
    print("  本机：   http://127.0.0.1:%d" % args.port)
    if lan_ip and args.host in ("0.0.0.0", "::"):
        print("  手机(同 Wi-Fi)：http://%s:%d" % (lan_ip, args.port))
    print("  Ctrl+C 停止")
    print("=" * 62)
    if not args.no_open:
        threading.Timer(0.6, lambda: webbrowser.open("http://127.0.0.1:%d" % args.port)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        httpd.server_close()
        shutil.rmtree(WORK_ROOT, ignore_errors=True)


if __name__ == "__main__":
    main()

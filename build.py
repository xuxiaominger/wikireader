#!/usr/bin/env python3
"""Build the single-file, fully offline WikiReader app.

Everything (CSS, JSZip, reader.js, Wikipedia globe icon) is inlined into one
HTML file, so it can be opened straight from disk in Chrome with no network.
"""
import base64
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent


def build_app() -> str:
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    css = (ROOT / "src/reader.css").read_text(encoding="utf-8")
    jszip = (ROOT / "vendor/jszip.min.js").read_text(encoding="utf-8")
    reader = (ROOT / "src/reader.js").read_text(encoding="utf-8")
    globe = base64.b64encode((ROOT / "assets-wiki-globe.png").read_bytes()).decode()

    def sub_once(pattern, repl, text, flags=0):
        new, n = re.subn(pattern, lambda m: repl, text, count=1, flags=flags)
        if n != 1:
            raise SystemExit(f"build: pattern not found exactly once: {pattern}")
        return new

    html = sub_once(r'<link rel="stylesheet" href="src/reader\.css">',
                    "<style id=\"reader-css\">\n" + css + "\n</style>", html)
    html = sub_once(r'<script src="vendor/jszip\.min\.js"></script>',
                    '<script id="reader-jszip">\n' + jszip.replace("</script", "<\\/script") + "\n</script>", html)
    html = sub_once(r'<script src="src/reader\.js"></script>',
                    '<script id="reader-script">\n' + reader.replace("</script", "<\\/script") + "\n</script>", html)
    html = sub_once(r'<img src="assets-wiki-globe\.png"', '<img src="data:image/png;base64,' + globe + '"', html)
    return html


if __name__ == "__main__":
    (ROOT / "dist").mkdir(exist_ok=True)
    app = build_app()
    (ROOT / "dist/wikireader-app.html").write_text(app, encoding="utf-8")
    print("dist/wikireader-app.html", len(app.encode("utf-8")), "bytes")

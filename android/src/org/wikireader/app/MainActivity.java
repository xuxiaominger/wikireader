package org.wikireader.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * WikiReader Android shell.
 *
 * The whole reader is the existing offline single-file HTML app (HTML + CSS +
 * JSZip + reader.js). It is served to the WebView from a private virtual
 * HTTPS origin (https://wikireader.local/...) via shouldInterceptRequest so
 * that fetch(), IndexedDB/localStorage and the <input type=file> picker all
 * behave like a normal secure website, with zero network access.
 *
 * Bridge additions (no network):
 *   - save offline HTML to the public Downloads folder;
 *   - "open with" an EPUB from any file manager.
 */
public class MainActivity extends Activity {
    private static final String TAG = "WikiReader";
    private static final String ORIGIN = "https://wikireader.local/";
    private static final int REQ_FILE = 4101;

    private WebView web;
    private ValueCallback<Uri[]> fileCallbacks;
    private long lastBack = 0;

    // save state for the JS bridge
    private OutputStream saveStream;
    private Uri saveUri;
    private String saveDisplayName;
    private final Object saveLock = new Object();

    private final Handler ui = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        web.setBackgroundColor(0xFF101418);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        getWindow().getDecorView().setBackgroundColor(0xFF101418);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(false);
        s.setUseWideViewPort(true);
        s.setTextZoom(100);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        // Everything is served from assets via the virtual origin; do NOT block
        // "network" loads (blob: page images would be blocked too). Outgoing
        // links are opened in the system browser and never load in this WebView.
        s.setBlockNetworkImage(false);
        s.setBlockNetworkLoads(false);

        web.addJavascriptInterface(new Bridge(), "WikiReaderAndroid");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                // Only our virtual HTTPS origin is served from assets. blob: /
                // data: URLs (page images, exported books) must fall through to
                // the WebView's own loader, otherwise covers get a 404.
                if (u == null) return null;
                String scheme = u.getScheme() == null ? "" : u.getScheme();
                if ("https".equals(scheme) && "wikireader.local".equals(u.getHost())) {
                    return serveLocal(u.getPath());
                }
                // Never contact the internet from inside the app: blocker for
                // any stray subresource. (blob:/data: are handled by WebView.)
                if (scheme.startsWith("http")) {
                    return new WebResourceResponse("text/plain", "utf-8", 403, "Blocked",
                            new HashMap<String, String>(),
                            new ByteArrayInputStream(new byte[0]));
                }
                return null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (u == null) return false;
                if ("wikireader.local".equals(u.getHost())) return false; // stay in app
                String scheme = u.getScheme() == null ? "" : u.getScheme();
                if (scheme.startsWith("http") || scheme.equals("mailto") || scheme.equals("tel")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, u));
                    } catch (Exception e) {
                        toast("无法打开链接：" + u);
                    }
                    return true;
                }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallbacks != null) fileCallbacks.onReceiveValue(null);
                fileCallbacks = callback;
                try {
                    Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    startActivityForResult(i, REQ_FILE);
                } catch (Exception e) {
                    fileCallbacks = null;
                    toast("无法打开文件选择器：" + e.getMessage());
                    return false;
                }
                return true;
            }

            @Override
            public void onConsoleMessage(String message, int lineNumber, String sourceID) {
                Log.d(TAG, message + " (" + sourceID + ":" + lineNumber + ")");
            }
        });

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            openFromIntent(getIntent());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openFromIntent(intent);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) web.saveState(outState);
    }

    private void openFromIntent(Intent intent) {
        Uri data = intent == null ? null : intent.getData();
        if (data != null) {
            try {
                String name = displayName(data);
                File dst = new File(getFilesDir(), "incoming.epub");
                try (InputStream in = getContentResolver().openInputStream(data);
                     OutputStream out = new FileOutputStream(dst)) {
                    copy(in, out);
                }
                String q = Uri.encode(name == null || name.isEmpty() ? "book.epub" : name);
                web.loadUrl(ORIGIN + "index.html?incoming=1&name=" + q);
                return;
            } catch (Exception e) {
                Log.w(TAG, "open incoming failed", e);
                toast("无法读取传入的 EPUB：" + e.getMessage());
            }
        }
        web.loadUrl(ORIGIN + "index.html");
    }

    private String displayName(Uri uri) {
        ContentResolver cr = getContentResolver();
        try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null) return n;
            }
        } catch (Exception ignored) {}
        String last = uri.getLastPathSegment();
        return last == null ? "book.epub" : last;
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        if (in == null) throw new IOException("empty stream");
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }

    /** Serve assets/www (and the copied incoming.epub) from a virtual origin. */
    private WebResourceResponse serveLocal(String path) {
        if (path == null || path.equals("/")) path = "/index.html";
        String rel = path.startsWith("/") ? path.substring(1) : path;
        try { rel = URLDecoder.decode(rel, "UTF-8"); } catch (Exception ignored) {}
        if (rel.contains("..")) return notFound();
        InputStream in = null;
        if (rel.equals("incoming.epub")) {
            File f = new File(getFilesDir(), "incoming.epub");
            try { if (f.isFile()) in = new FileInputStream(f); } catch (IOException ignored) {}
        } else {
            try { in = getAssets().open("www/" + rel); } catch (IOException ignored) {}
        }
        if (in == null) return notFound();
        String mime = mimeFor(rel);
        String enc = mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") || mime.contains("xml") ? "utf-8" : null;
        return new WebResourceResponse(mime, enc, 200, "OK", new HashMap<String, String>(), in);
    }

    private WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                new HashMap<String, String>(), new ByteArrayInputStream("Not found".getBytes(StandardCharsets.UTF_8)));
    }

    private static String mimeFor(String path) {
        int dot = path.lastIndexOf('.');
        String ext = dot < 0 ? "" : path.substring(dot + 1).toLowerCase();
        switch (ext) {
            case "html": case "htm": return "text/html";
            case "js": return "application/javascript";
            case "css": return "text/css";
            case "json": return "application/json";
            case "epub": return "application/epub+zip";
            case "png": return "image/png";
            case "jpg": case "jpeg": return "image/jpeg";
            case "svg": return "image/svg+xml";
            case "webp": return "image/webp";
            case "woff2": return "font/woff2";
            default: return "application/octet-stream";
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            ValueCallback<Uri[]> cb = fileCallbacks;
            fileCallbacks = null;
            if (cb == null) return;
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
            cb.onReceiveValue(result);
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBack < 2200) {
            super.onBackPressed();
        } else {
            lastBack = now;
            toast("再按一次返回键退出");
        }
    }

    private void toast(final String msg) {
        ui.post(() -> Toast.makeText(this, msg, Toast.LENGTH_LONG).show());
    }

    @Override
    protected void onDestroy() {
        closeSaveQuietly();
        if (web != null) {
            web.setWebChromeClient(null);
            web.setWebViewClient(null);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private void closeSaveQuietly() {
        synchronized (saveLock) {
            if (saveStream != null) {
                try { saveStream.close(); } catch (Exception ignored) {}
                saveStream = null;
            }
        }
    }

    /** JS bridge used by reader.js when exporting a self-contained offline HTML. */
    public class Bridge {
        @JavascriptInterface
        public void beginSave(String name, String mime) {
            synchronized (saveLock) {
                closeSaveQuietly();
                String safe = sanitize(name);
                saveDisplayName = safe;
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        ContentValues v = new ContentValues();
                        v.put(MediaStore.Downloads.DISPLAY_NAME, safe);
                        v.put(MediaStore.Downloads.MIME_TYPE, mime == null || mime.isEmpty() ? "text/html" : mime);
                        v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/WikiReader");
                        v.put(MediaStore.Downloads.IS_PENDING, 1);
                        saveUri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                        if (saveUri == null) throw new IOException("MediaStore insert failed");
                        saveStream = getContentResolver().openOutputStream(saveUri);
                    } else {
                        File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                        if (dir == null) dir = getFilesDir();
                        dir.mkdirs();
                        File f = new File(dir, safe);
                        saveUri = null;
                        saveStream = new FileOutputStream(f);
                        saveDisplayName = f.getAbsolutePath();
                    }
                } catch (Exception e) {
                    Log.w(TAG, "beginSave failed", e);
                    saveStream = null;
                    saveUri = null;
                    toast("无法创建保存文件：" + e.getMessage());
                }
            }
        }

        @JavascriptInterface
        public void appendChunk(String base64) {
            synchronized (saveLock) {
                if (saveStream == null) return;
                try {
                    byte[] data = Base64.decode(base64, Base64.DEFAULT);
                    saveStream.write(data);
                } catch (Exception e) {
                    Log.w(TAG, "appendChunk failed", e);
                }
            }
        }

        @JavascriptInterface
        public void finishSave() {
            String where;
            synchronized (saveLock) {
                if (saveStream == null) {
                    toast("保存失败：没有可写入的文件");
                    return;
                }
                try {
                    saveStream.flush();
                    saveStream.close();
                } catch (Exception e) {
                    Log.w(TAG, "finishSave close failed", e);
                }
                saveStream = null;
                if (saveUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    try {
                        ContentValues v = new ContentValues();
                        v.put(MediaStore.Downloads.IS_PENDING, 0);
                        getContentResolver().update(saveUri, v, null, null);
                    } catch (Exception e) {
                        Log.w(TAG, "clear pending failed", e);
                    }
                }
                where = saveDisplayName;
                saveUri = null;
            }
            toast("已保存到「下载」：WikiReader/" + where);
        }
    }

    private static String sanitize(String name) {
        if (name == null || name.trim().isEmpty()) return "wikireader-offline.html";
        String s = name.replace('/', '_').replace('\\', '_').replace(':', '_')
                .replace('*', '_').replace('?', '_').replace('"', '_')
                .replace('<', '_').replace('>', '_').replace('|', '_').trim();
        if (s.isEmpty() || s.equals(".") || s.equals("..")) return "wikireader-offline.html";
        return s;
    }
}

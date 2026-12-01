package com.mamba.iptvpro;

import android.app.PictureInPictureParams;
import android.app.UiModeManager;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Rational;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * MAMBA IPTV PRO - Actividad principal.
 * - Pantalla completa inmersiva (teléfono y Android TV).
 * - Puente JS "MambaNative": User-Agent, PiP nativo, abrir intents (VLC), guardar backups, pantalla encendida.
 * - Interceptor de red que añade cabeceras CORS a las peticiones GET externas (listas, playlists HLS, segmentos)
 *   para que HLS.js y mpegts.js funcionen con servidores IPTV que no envían CORS.
 * - Botón atrás / BACK del control remoto delegado a la web (window.mambaBack).
 */
public class MainActivity extends BridgeActivity {

    private static volatile String userAgent = null;
    private static final Pattern URI_ATTR = Pattern.compile("URI=\"([^\"]+)\"");

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        goImmersive();

        final Bridge b = getBridge();
        final WebView webView = b.getWebView();
        WebSettings ws = webView.getSettings();
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        ws.setDomStorageEnabled(true);
        userAgent = ws.getUserAgentString();

        webView.addJavascriptInterface(new NativeBridge(), "MambaNative");
        b.setWebViewClient(new MambaWebViewClient(b));

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){try{return window.mambaBack&&window.mambaBack()?'1':'0'}catch(e){return '0'}})()",
                    value -> {
                        if (value == null || !value.contains("1")) {
                            finish();
                        }
                    }
                );
            }
        });
    }

    private void goImmersive() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowInsetsControllerCompat c = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        c.hide(WindowInsetsCompat.Type.systemBars());
        c.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) goImmersive();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        WebView wv = getBridge() != null ? getBridge().getWebView() : null;
        if (wv != null) {
            wv.evaluateJavascript("window.mambaPip&&window.mambaPip(" + isInPictureInPictureMode + ")", null);
        }
    }

    // ---------------------------------------------------------------- JS bridge
    private class NativeBridge {

        @JavascriptInterface
        public void setUserAgent(final String ua) {
            runOnUiThread(() -> {
                WebView wv = getBridge().getWebView();
                if (ua == null || ua.trim().isEmpty()) {
                    wv.getSettings().setUserAgentString(null);
                } else {
                    wv.getSettings().setUserAgentString(ua.trim());
                }
                userAgent = wv.getSettings().getUserAgentString();
            });
        }

        @JavascriptInterface
        public boolean openIntent(String url) {
            return handleExternalUrl(url);
        }

        @JavascriptInterface
        public boolean openUrl(String url) {
            return handleExternalUrl(url);
        }

        @JavascriptInterface
        public boolean enterPip() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
            if (!getPackageManager().hasSystemFeature("android.software.picture_in_picture")) return false;
            runOnUiThread(() -> {
                try {
                    PictureInPictureParams params = new PictureInPictureParams.Builder()
                        .setAspectRatio(new Rational(16, 9))
                        .build();
                    enterPictureInPictureMode(params);
                } catch (Exception ignored) {
                    // El dispositivo rechazó PiP (p. ej. modo multiventana desactivado)
                }
            });
            return true;
        }

        @JavascriptInterface
        public void keepScreenOn(final boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public boolean isTv() {
            UiModeManager ui = (UiModeManager) getSystemService(UI_MODE_SERVICE);
            return ui != null && ui.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION;
        }

        @JavascriptInterface
        public String getVersion() {
            try {
                PackageInfo p = getPackageManager().getPackageInfo(getPackageName(), 0);
                return p.versionName;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public String saveFile(String name, String mime, String content) {
            byte[] data = content == null ? new byte[0] : content.getBytes(StandardCharsets.UTF_8);
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver cr = getContentResolver();
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                    v.put(MediaStore.MediaColumns.MIME_TYPE, mime == null ? "application/octet-stream" : mime);
                    v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                    if (uri == null) return "";
                    try (OutputStream os = cr.openOutputStream(uri)) {
                        if (os == null) return "";
                        os.write(data);
                    }
                    return "Descargas/" + name;
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) dir = getFilesDir();
                    if (!dir.exists() && !dir.mkdirs()) return "";
                    File f = new File(dir, name);
                    try (FileOutputStream fos = new FileOutputStream(f)) {
                        fos.write(data);
                    }
                    return f.getAbsolutePath();
                }
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void exitApp() {
            runOnUiThread(MainActivity.this::finish);
        }
    }

    // ---------------------------------------------------------------- intents
    private boolean handleExternalUrl(String url) {
        if (url == null || url.isEmpty()) return false;
        try {
            if (url.startsWith("intent:")) {
                Intent intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
                intent.setComponent(null);
                intent.setSelector(null);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    startActivity(intent);
                    return true;
                } catch (ActivityNotFoundException notFound) {
                    // Sin el paquete: probar sin package (cualquier reproductor), luego fallback/market.
                    String pkg = intent.getPackage();
                    String fallback = intent.getStringExtra("browser_fallback_url");
                    if (intent.getData() != null) {
                        try {
                            Intent any = new Intent(Intent.ACTION_VIEW);
                            any.setDataAndType(intent.getData(), intent.getType() != null ? intent.getType() : "video/*");
                            any.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            if (pkg == null) {
                                startActivity(Intent.createChooser(any, "Abrir con"));
                                return true;
                            }
                        } catch (Exception ignored) { }
                    }
                    if (pkg != null) {
                        try {
                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + pkg))
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                            return true;
                        } catch (ActivityNotFoundException e2) {
                            if (fallback == null) fallback = "https://play.google.com/store/apps/details?id=" + pkg;
                        }
                    }
                    if (fallback != null) {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(fallback)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                        return true;
                    }
                    return false;
                }
            }
            Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(view);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    // ---------------------------------------------------------------- WebView client
    private class MambaWebViewClient extends BridgeWebViewClient {

        MambaWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            String url = request.getUrl().toString();
            String scheme = request.getUrl().getScheme();
            if (scheme != null && !scheme.equals("http") && !scheme.equals("https")
                && !scheme.equals("data") && !scheme.equals("blob")) {
                handleExternalUrl(url);
                return true;
            }
            return super.shouldOverrideUrlLoading(view, request);
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            WebResourceResponse local = super.shouldInterceptRequest(view, request);
            if (local != null) return local;
            try {
                return corsFetch(request);
            } catch (Exception e) {
                return null;
            }
        }
    }

    private static boolean isSkippedHost(String host) {
        if (host == null) return true;
        host = host.toLowerCase(Locale.ROOT);
        return host.equals("localhost") || host.equals("127.0.0.1")
            || host.endsWith("jsdelivr.net") || host.endsWith("unpkg.com")
            || host.endsWith("googleapis.com") || host.endsWith("gstatic.com")
            || host.endsWith("github.io") || host.endsWith("github.com")
            || host.endsWith("githubusercontent.com");
    }

    /** Descarga la petición GET externa y la devuelve con cabeceras CORS abiertas. */
    private WebResourceResponse corsFetch(WebResourceRequest request) throws Exception {
        if (request.isForMainFrame()) return null;
        Uri u = request.getUrl();
        String scheme = u.getScheme();
        if (scheme == null || !(scheme.equals("http") || scheme.equals("https"))) return null;
        if (isSkippedHost(u.getHost())) return null;

        Map<String, String> reqHeaders = request.getRequestHeaders();
        String accept = header(reqHeaders, "Accept");
        if (accept != null && accept.startsWith("image/")) return null;

        String method = request.getMethod();
        if ("OPTIONS".equalsIgnoreCase(method)) {
            Map<String, String> h = new HashMap<>();
            h.put("Access-Control-Allow-Origin", "*");
            h.put("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
            h.put("Access-Control-Allow-Headers", "*");
            h.put("Access-Control-Max-Age", "86400");
            return new WebResourceResponse("text/plain", "utf-8", 204, "No Content", h, new ByteArrayInputStream(new byte[0]));
        }
        if (!"GET".equalsIgnoreCase(method)) return null;

        String current = u.toString();
        HttpURLConnection conn = null;
        boolean redirected = false;
        for (int i = 0; i < 6; i++) {
            conn = (HttpURLConnection) new URL(current).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            String ua = userAgent;
            if (ua != null) conn.setRequestProperty("User-Agent", ua);
            for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
                String k = e.getKey();
                if (k == null) continue;
                String lk = k.toLowerCase(Locale.ROOT);
                if (lk.equals("origin") || lk.equals("user-agent") || lk.equals("x-requested-with")
                    || lk.startsWith("sec-") || lk.equals("accept-encoding")) continue;
                conn.setRequestProperty(k, e.getValue());
            }
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400 && code != 304) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null) return null;
                current = new URL(new URL(current), loc).toString();
                redirected = true;
                continue;
            }
            break;
        }
        if (conn == null) return null;
        int status = conn.getResponseCode();
        if (status >= 300 && status < 400) return null;

        String reason = conn.getResponseMessage();
        if (reason == null || reason.trim().isEmpty()) reason = status < 400 ? "OK" : "Error";

        String contentType = conn.getContentType();
        String mime = "application/octet-stream";
        String charset = null;
        if (contentType != null) {
            String[] parts = contentType.split(";");
            mime = parts[0].trim();
            for (String p : parts) {
                p = p.trim();
                if (p.toLowerCase(Locale.ROOT).startsWith("charset=")) charset = p.substring(8).replace("\"", "");
            }
        }

        Map<String, String> outHeaders = new HashMap<>();
        for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
            String k = e.getKey();
            if (k == null) continue;
            String lk = k.toLowerCase(Locale.ROOT);
            if (lk.startsWith("access-control-") || lk.equals("content-encoding")
                || lk.equals("transfer-encoding") || lk.equals("set-cookie")) continue;
            outHeaders.put(k, join(e.getValue()));
        }
        outHeaders.put("Access-Control-Allow-Origin", "*");
        outHeaders.put("Access-Control-Expose-Headers", "*");

        InputStream body = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        if (body == null) body = new ByteArrayInputStream(new byte[0]);

        String lowerMime = mime.toLowerCase(Locale.ROOT);
        boolean playlist = lowerMime.contains("mpegurl") || current.toLowerCase(Locale.ROOT).contains(".m3u8");
        if (redirected && playlist && status < 400) {
            // La URL final cambió: hacemos absolutas las rutas relativas para que HLS.js resuelva bien.
            byte[] raw = readAll(body);
            String text = new String(raw, StandardCharsets.UTF_8);
            if (text.startsWith("#EXTM3U") || text.startsWith("﻿#EXTM3U")) {
                text = absolutize(text, current);
                raw = text.getBytes(StandardCharsets.UTF_8);
                outHeaders.remove("Content-Length");
                outHeaders.remove("content-length");
            }
            body = new ByteArrayInputStream(raw);
        }
        return new WebResourceResponse(mime, charset, status, reason, outHeaders, body);
    }

    private static String header(Map<String, String> h, String name) {
        for (Map.Entry<String, String> e : h.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name)) return e.getValue();
        }
        return null;
    }

    private static String join(List<String> values) {
        if (values == null || values.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < values.size(); i++) {
            if (i > 0) sb.append(", ");
            sb.append(values.get(i));
        }
        return sb.toString();
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
        in.close();
        return bos.toByteArray();
    }

    private static String absolutize(String text, String base) {
        URI baseUri;
        try {
            baseUri = new URI(base);
        } catch (Exception e) {
            return text;
        }
        StringBuilder out = new StringBuilder();
        String[] lines = text.split("\r?\n", -1);
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            String t = line.trim();
            if (t.isEmpty()) {
                out.append(line);
            } else if (t.startsWith("#")) {
                Matcher m = URI_ATTR.matcher(line);
                StringBuffer sb = new StringBuffer();
                while (m.find()) {
                    m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + resolve(baseUri, m.group(1)) + "\""));
                }
                m.appendTail(sb);
                out.append(sb);
            } else {
                out.append(resolve(baseUri, t));
            }
            if (i < lines.length - 1) out.append('\n');
        }
        return out.toString();
    }

    private static String resolve(URI base, String ref) {
        try {
            if (ref.startsWith("http://") || ref.startsWith("https://") || ref.startsWith("data:")) return ref;
            return base.resolve(ref.replace(" ", "%20")).toString();
        } catch (Exception e) {
            return ref;
        }
    }
}

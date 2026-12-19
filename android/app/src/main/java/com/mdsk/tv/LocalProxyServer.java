package com.mdsk.tv;

import android.content.res.AssetManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

/**
 * Embedded local HTTP server & CORS-free IPTV streaming proxy for Android / Android TV.
 */
public final class LocalProxyServer {
    private static final String DEFAULT_UA = "VLC/3.0.20 LibVLC/3.0.20";
    private static final String MAG_UA = "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3";
    private static final Pattern TAG_URI_RE = Pattern.compile("URI=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);

    private final AssetManager assets;
    private final ServerSocket serverSocket;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private volatile boolean running = true;

    public LocalProxyServer(AssetManager assets) throws IOException {
        this.assets = assets;
        this.serverSocket = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"));
        Thread acceptThread = new Thread(this::acceptLoop, "mdsk-proxy-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public int getPort() {
        return serverSocket.getLocalPort();
    }

    public void stop() {
        running = false;
        try { serverSocket.close(); } catch (IOException ignored) {}
        pool.shutdownNow();
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket client = serverSocket.accept();
                client.setTcpNoDelay(true);
                pool.execute(() -> handleClient(client));
            } catch (IOException e) {
                if (!running) break;
            }
        }
    }

    private void handleClient(Socket socket) {
        try (Socket s = socket;
             InputStream rawIn = new BufferedInputStream(s.getInputStream());
             OutputStream out = s.getOutputStream()) {

            ByteArrayOutputStream headerBuf = new ByteArrayOutputStream();
            int prev3 = 0, prev2 = 0, prev1 = 0, cur;
            while ((cur = rawIn.read()) != -1) {
                headerBuf.write(cur);
                if (prev3 == '\r' && prev2 == '\n' && prev1 == '\r' && cur == '\n') break;
                prev3 = prev2; prev2 = prev1; prev1 = cur;
                if (headerBuf.size() > 65536) return;
            }

            String headerStr = headerBuf.toString("US-ASCII");
            String[] lines = headerStr.split("\r\n");
            if (lines.length == 0) return;

            String[] reqLine = lines[0].split(" ");
            if (reqLine.length < 2) return;
            String method = reqLine[0].toUpperCase(Locale.ROOT);
            String target = reqLine[1];
            int qIdx = target.indexOf('?');
            String path = qIdx >= 0 ? target.substring(0, qIdx) : target;
            String query = qIdx >= 0 ? target.substring(qIdx + 1) : "";

            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) {
                    headers.put(lines[i].substring(0, colon).trim().toLowerCase(Locale.ROOT),
                            lines[i].substring(colon + 1).trim());
                }
            }

            String bodyText = "";
            if (headers.containsKey("content-length")) {
                int len = Integer.parseInt(headers.get("content-length"));
                if (len > 0 && len <= 16_777_216) {
                    byte[] bodyBytes = new byte[len];
                    int read = 0;
                    while (read < len) {
                        int n = rawIn.read(bodyBytes, read, len - read);
                        if (n <= 0) break;
                        read += n;
                    }
                    bodyText = new String(bodyBytes, 0, read, StandardCharsets.UTF_8);
                }
            }

            if ("OPTIONS".equals(method)) {
                sendHead(out, 200, "text/plain", 0, null);
                return;
            }

            if ("/api/health".equals(path)) {
                JSONObject res = new JSONObject();
                res.put("app", "MDSK TV");
                res.put("version", "2.4.0");
                res.put("status", "ready");
                res.put("runtime", "Android Native");
                sendJson(out, 200, res.toString());
                return;
            }

            if ("/api/fetch".equals(path)) {
                handleFetch(out, method, query, bodyText);
                return;
            }

            if ("/api/stream".equals(path)) {
                handleStream(out, query, headers);
                return;
            }

            if ("/api/xtream".equals(path) && "POST".equals(method)) {
                handleXtream(out, bodyText);
                return;
            }

            if ("/api/stalker/channels".equals(path) && "POST".equals(method)) {
                handleStalkerChannels(out, bodyText);
                return;
            }

            if ("/api/stalker/resolve".equals(path) && "POST".equals(method)) {
                handleStalkerResolve(out, bodyText);
                return;
            }

            serveAsset(out, path);
        } catch (Exception ignored) {
        }
    }

    private void handleFetch(OutputStream out, String method, String query, String bodyText) throws Exception {
        try {
            String url, ua = "", ref = "";
            if ("POST".equals(method)) {
                JSONObject b = bodyText.isEmpty() ? new JSONObject() : new JSONObject(bodyText);
                url = b.optString("url", "");
                ua = b.optString("userAgent", "");
                ref = b.optString("referer", "");
            } else {
                Map<String, String> qs = parseQuery(query);
                url = qs.getOrDefault("url", "");
                ua = qs.getOrDefault("ua", "");
                ref = qs.getOrDefault("ref", "");
            }
            FetchResult fr = fetchText(url, ua, ref);
            JSONObject res = new JSONObject();
            res.put("status", fr.status);
            res.put("contentType", fr.contentType);
            res.put("finalUrl", fr.finalUrl);
            res.put("body", fr.body);
            sendJson(out, 200, res.toString());
        } catch (Exception ex) {
            JSONObject err = new JSONObject();
            err.put("error", ex.getMessage() != null ? ex.getMessage() : "Erreur fetch");
            sendJson(out, 400, err.toString());
        }
    }

    private void handleStream(OutputStream out, String query, Map<String, String> reqHeaders) throws Exception {
        Map<String, String> qs = parseQuery(query);
        String url = qs.getOrDefault("url", "").trim();
        String ua = qs.getOrDefault("ua", "");
        String ref = qs.getOrDefault("ref", "");
        boolean raw = "true".equalsIgnoreCase(qs.getOrDefault("raw", ""));

        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            sendJson(out, 400, "{\"error\":\"Invalid stream URL\"}");
            return;
        }

        HttpURLConnection conn = openConnectionFollowingRedirects(url, ua, ref, reqHeaders.get("range"));
        try {
            int code = conn.getResponseCode();
            String finalUrl = conn.getURL().toString();
            String ct = conn.getContentType() != null ? conn.getContentType() : "";
            String lowerPath = URI.create(finalUrl).getPath().toLowerCase(Locale.ROOT);
            boolean isHls = !raw && (lowerPath.endsWith(".m3u8") || lowerPath.endsWith(".m3u") || ct.toLowerCase(Locale.ROOT).contains("mpegurl"));

            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (in == null) {
                sendHead(out, code, "text/plain", 0, null);
                return;
            }

            if (isHls && code < 400) {
                String manifest = readAllUtf8(in);
                if (manifest.trim().toUpperCase(Locale.ROOT).startsWith("#EXTM3U")) {
                    String rewritten = rewriteHls(manifest, URI.create(finalUrl), ua, ref);
                    byte[] bytes = rewritten.getBytes(StandardCharsets.UTF_8);
                    Map<String, String> extra = Map.of("Cache-Control", "no-store");
                    sendHead(out, code, "application/vnd.apple.mpegurl; charset=utf-8", bytes.length, extra);
                    out.write(bytes);
                    return;
                }
                byte[] bytes = manifest.getBytes(StandardCharsets.UTF_8);
                sendHead(out, code, ct.isEmpty() ? "video/mp2t" : ct, bytes.length, Map.of("Cache-Control", "no-store"));
                out.write(bytes);
                return;
            }

            long cl = conn.getContentLengthLong();
            Map<String, String> extra = new HashMap<>();
            extra.put("Cache-Control", "no-store");
            if (conn.getHeaderField("Content-Range") != null) extra.put("Content-Range", conn.getHeaderField("Content-Range"));
            if (conn.getHeaderField("Accept-Ranges") != null) extra.put("Accept-Ranges", conn.getHeaderField("Accept-Ranges"));

            String outCt = (!ct.isEmpty() && !ct.contains("octet-stream")) ? ct : inferMime(lowerPath);
            sendHead(out, code, outCt, cl, extra);

            byte[] buf = new byte[32768];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        } finally {
            conn.disconnect();
        }
    }

    private void handleXtream(OutputStream out, String bodyText) throws Exception {
        try {
            JSONObject b = new JSONObject(bodyText);
            String srv = b.optString("serverUrl", "").trim().replaceAll("/+$", "");
            if (!srv.startsWith("http://") && !srv.startsWith("https://")) srv = "http://" + srv;
            String u = URLEncoder.encode(b.optString("username", ""), "UTF-8");
            String p = URLEncoder.encode(b.optString("password", ""), "UTF-8");
            String mode = b.optString("mode", "").toLowerCase(Locale.ROOT);
            String ua = b.optString("userAgent", "");

            String ep;
            if ("xmltv".equals(mode)) {
                ep = srv + "/xmltv.php?username=" + u + "&password=" + p;
            } else if ("m3u".equals(mode)) {
                ep = srv + "/get.php?username=" + u + "&password=" + p + "&type=m3u_plus&output=ts";
            } else {
                ep = srv + "/player_api.php?username=" + u + "&password=" + p;
                String action = b.optString("action", "");
                if (!action.isEmpty()) ep += "&action=" + URLEncoder.encode(action, "UTF-8");
                String extra = b.optString("ExtraQuery", b.optString("extraQuery", ""));
                if (!extra.isEmpty()) ep += "&" + extra.replaceFirst("^&+", "");
            }

            FetchResult fr = fetchText(ep, ua, "");
            if (fr.status >= 400) {
                sendJson(out, 400, new JSONObject().put("error", "Xtream HTTP " + fr.status).toString());
                return;
            }
            if ("xmltv".equals(mode) || "m3u".equals(mode)) {
                sendJson(out, 200, new JSONObject().put("body", fr.body).toString());
            } else {
                sendJson(out, 200, fr.body);
            }
        } catch (Exception ex) {
            sendJson(out, 400, new JSONObject().put("error", String.valueOf(ex.getMessage())).toString());
        }
    }

    private void handleStalkerChannels(OutputStream out, String bodyText) throws Exception {
        try {
            JSONObject b = new JSONObject(bodyText);
            String portal = b.optString("portalUrl", "");
            String mac = b.optString("macAddress", "").trim().toUpperCase(Locale.ROOT);
            String[] conn = connectStalker(portal, mac);
            String ep = conn[0], tok = conn[1];

            JSONObject genresDoc = stalkerJson(ep, mac, tok, "type=itv&action=get_genres&JsHttpRequest=1-xml");
            JSONObject chDoc = stalkerJson(ep, mac, tok, "type=itv&action=get_all_channels&force_ch_link_check=&JsHttpRequest=1-xml");

            Map<String, String> genreMap = new HashMap<>();
            JSONArray gArr = genresDoc.optJSONArray("js");
            if (gArr != null) {
                for (int i = 0; i < gArr.length(); i++) {
                    JSONObject g = gArr.optJSONObject(i);
                    if (g != null) genreMap.put(g.optString("id"), g.optString("title"));
                }
            }

            JSONArray rawChannels = null;
            Object jsObj = chDoc.opt("js");
            if (jsObj instanceof JSONArray) rawChannels = (JSONArray) jsObj;
            else if (jsObj instanceof JSONObject) rawChannels = ((JSONObject) jsObj).optJSONArray("data");

            URI epUri = URI.create(ep);
            String origin = epUri.getScheme() + "://" + epUri.getAuthority();
            JSONArray outArr = new JSONArray();
            if (rawChannels != null) {
                for (int i = 0; i < rawChannels.length(); i++) {
                    JSONObject ch = rawChannels.optJSONObject(i);
                    if (ch == null) continue;
                    String name = ch.optString("name", "");
                    String cmd = ch.optString("cmd", "");
                    if (name.isEmpty() || cmd.isEmpty()) continue;
                    String logo = ch.optString("logo", "");
                    if (!logo.isEmpty() && !logo.startsWith("http")) {
                        logo = origin + "/stalker_portal/misc/logos/320/" + logo.replaceFirst("^/+", "");
                    }
                    JSONObject item = new JSONObject();
                    item.put("id", ch.optString("id", String.valueOf(i)));
                    item.put("number", ch.optString("number", ""));
                    item.put("name", name);
                    item.put("group", genreMap.getOrDefault(ch.optString("tv_genre_id", ""), "Live TV"));
                    item.put("logo", logo);
                    item.put("cmd", cmd);
                    item.put("xmlTvId", ch.optString("xmltv_id", ""));
                    outArr.put(item);
                }
            }

            JSONObject res = new JSONObject();
            res.put("endpoint", ep);
            res.put("token", tok);
            res.put("channels", outArr);
            sendJson(out, 200, res.toString());
        } catch (Exception ex) {
            sendJson(out, 400, new JSONObject().put("error", String.valueOf(ex.getMessage())).toString());
        }
    }

    private void handleStalkerResolve(OutputStream out, String bodyText) throws Exception {
        try {
            JSONObject b = new JSONObject(bodyText);
            String portal = b.optString("portalUrl", "");
            String mac = b.optString("macAddress", "").trim().toUpperCase(Locale.ROOT);
            String cmd = b.optString("cmd", "");
            String tok = b.optString("token", "");
            String ep = portal;
            if (tok.isEmpty()) {
                String[] conn = connectStalker(portal, mac);
                ep = conn[0]; tok = conn[1];
            }
            JSONObject doc = stalkerJson(ep, mac, tok,
                    "type=itv&action=create_link&cmd=" + URLEncoder.encode(cmd, "UTF-8") +
                    "&series=&forced_storage=0&disable_ad=0&download=0&force_ch_link_check=0&JsHttpRequest=1-xml");
            JSONObject js = doc.optJSONObject("js");
            String resolved = js != null ? js.optString("cmd", cmd) : cmd;
            String[] parts = resolved.trim().split("\\s+", 2);
            String finalUrl = (parts.length == 2 && parts[1].startsWith("http")) ? parts[1].trim() : resolved.trim();
            sendJson(out, 200, new JSONObject().put("streamUrl", finalUrl).toString());
        } catch (Exception ex) {
            sendJson(out, 400, new JSONObject().put("error", String.valueOf(ex.getMessage())).toString());
        }
    }

    private String[] connectStalker(String portalUrl, String mac) throws Exception {
        String base = portalUrl.trim().replaceAll("/+$", "");
        if (!base.startsWith("http://") && !base.startsWith("https://")) base = "http://" + base;
        String[] candidates = base.toLowerCase(Locale.ROOT).endsWith(".php")
                ? new String[]{base}
                : new String[]{base + "/portal.php", base + "/stalker_portal/server/load.php", base + "/c/portal.php", base + "/server/load.php"};
        for (String ep : candidates) {
            try {
                JSONObject doc = stalkerJson(ep, mac, "", "type=stb&action=handshake&token=&JsHttpRequest=1-xml");
                JSONObject js = doc.optJSONObject("js");
                if (js != null && !js.optString("token", "").isEmpty()) {
                    return new String[]{ep, js.optString("token")};
                }
            } catch (Exception ignored) {}
        }
        throw new IOException("Handshake Stalker impossible.");
    }

    private JSONObject stalkerJson(String endpoint, String mac, String token, String query) throws Exception {
        String sep = endpoint.contains("?") ? "&" : "?";
        HttpURLConnection conn = (HttpURLConnection) new URL(endpoint + sep + query).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(20000);
        conn.setRequestProperty("User-Agent", MAG_UA);
        conn.setRequestProperty("X-User-Agent", "Model: MAG250; Link: WiFi");
        conn.setRequestProperty("Cookie", "mac=" + URLEncoder.encode(mac, "UTF-8") + "; stb_lang=en; timezone=Europe/Paris");
        if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
        try (InputStream in = conn.getInputStream()) {
            return new JSONObject(readAllUtf8(in));
        } finally {
            conn.disconnect();
        }
    }

    private FetchResult fetchText(String url, String ua, String ref) throws Exception {
        HttpURLConnection conn = openConnectionFollowingRedirects(url, ua, ref, null);
        try {
            int code = conn.getResponseCode();
            String finalUrl = conn.getURL().toString();
            String ct = conn.getContentType() != null ? conn.getContentType() : "text/plain";
            InputStream raw = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (raw == null) return new FetchResult(code, ct, finalUrl, "");
            if ("gzip".equalsIgnoreCase(conn.getContentEncoding()) || finalUrl.toLowerCase(Locale.ROOT).endsWith(".gz")) {
                raw = new GZIPInputStream(raw);
            }
            return new FetchResult(code, ct, finalUrl, readAllUtf8(raw));
        } finally {
            conn.disconnect();
        }
    }

    private HttpURLConnection openConnectionFollowingRedirects(String urlStr, String ua, String ref, String rangeHeader) throws Exception {
        String current = urlStr;
        for (int i = 0; i < 8; i++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(0);
            conn.setRequestProperty("User-Agent", ua != null && !ua.trim().isEmpty() ? ua.trim() : DEFAULT_UA);
            conn.setRequestProperty("Accept", "*/*");
            if (ref != null && !ref.trim().isEmpty()) conn.setRequestProperty("Referer", ref.trim());
            if (rangeHeader != null && !rangeHeader.isEmpty()) conn.setRequestProperty("Range", rangeHeader);
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) break;
                current = URI.create(current).resolve(loc).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects");
    }

    private String rewriteHls(String manifest, URI baseUri, String ua, String ref) throws Exception {
        StringBuilder sb = new StringBuilder(manifest.length() * 2);
        for (String rawLine : manifest.replace("\r\n", "\n").split("\n")) {
            String trimmed = rawLine.trim();
            if (trimmed.isEmpty()) { sb.append('\n'); continue; }
            if (trimmed.startsWith("#")) {
                if (trimmed.toUpperCase(Locale.ROOT).contains("URI=\"")) {
                    Matcher m = TAG_URI_RE.matcher(rawLine);
                    StringBuffer buf = new StringBuffer();
                    while (m.find()) {
                        m.appendReplacement(buf, Matcher.quoteReplacement("URI=\"" + buildProxyUrl(baseUri, m.group(1), ua, ref) + "\""));
                    }
                    m.appendTail(buf);
                    sb.append(buf).append('\n');
                } else {
                    sb.append(rawLine).append('\n');
                }
                continue;
            }
            sb.append(buildProxyUrl(baseUri, trimmed, ua, ref)).append('\n');
        }
        return sb.toString();
    }

    private String buildProxyUrl(URI baseUri, String rel, String ua, String ref) throws Exception {
        String resolved = baseUri.resolve(rel).toString();
        StringBuilder qs = new StringBuilder("/api/stream?url=").append(URLEncoder.encode(resolved, "UTF-8"));
        if (ua != null && !ua.isEmpty()) qs.append("&ua=").append(URLEncoder.encode(ua, "UTF-8"));
        if (ref != null && !ref.isEmpty()) qs.append("&ref=").append(URLEncoder.encode(ref, "UTF-8"));
        return qs.toString();
    }

    private void serveAsset(OutputStream out, String path) throws IOException {
        String clean = path.replace("..", "").replaceFirst("^/+", "");
        if (clean.isEmpty()) clean = "index.html";
        byte[] bytes;
        try (InputStream is = assets.open("www/" + clean)) {
            bytes = readAllBytes(is);
        } catch (IOException ex) {
            clean = "index.html";
            try (InputStream is = assets.open("www/index.html")) {
                bytes = readAllBytes(is);
            }
        }
        sendHead(out, 200, inferMime(clean.toLowerCase(Locale.ROOT)), bytes.length, Map.of("Cache-Control", "no-cache"));
        out.write(bytes);
    }

    private String inferMime(String p) {
        if (p.endsWith(".html")) return "text/html; charset=utf-8";
        if (p.endsWith(".css")) return "text/css; charset=utf-8";
        if (p.endsWith(".js")) return "application/javascript; charset=utf-8";
        if (p.endsWith(".json")) return "application/json; charset=utf-8";
        if (p.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".ico")) return "image/x-icon";
        if (p.endsWith(".ts")) return "video/mp2t";
        if (p.endsWith(".mp4")) return "video/mp4";
        return "application/octet-stream";
    }

    private void sendJson(OutputStream out, int code, String json) throws IOException {
        byte[] b = json.getBytes(StandardCharsets.UTF_8);
        sendHead(out, code, "application/json; charset=utf-8", b.length, null);
        out.write(b);
    }

    private void sendHead(OutputStream out, int code, String ct, long cl, Map<String, String> extra) throws IOException {
        String reason = code == 200 ? "OK" : (code == 206 ? "Partial Content" : (code == 400 ? "Bad Request" : "Error"));
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Connection: close\r\n");
        if (ct != null && !ct.isEmpty()) sb.append("Content-Type: ").append(ct).append("\r\n");
        if (cl >= 0) sb.append("Content-Length: ").append(cl).append("\r\n");
        if (extra != null) {
            for (Map.Entry<String, String> e : extra.entrySet()) {
                sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
            }
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private Map<String, String> parseQuery(String q) throws Exception {
        Map<String, String> map = new HashMap<>();
        if (q == null || q.isEmpty()) return map;
        for (String pair : q.split("&")) {
            int idx = pair.indexOf('=');
            if (idx >= 0) {
                map.put(URLDecoder.decode(pair.substring(0, idx), "UTF-8"),
                        URLDecoder.decode(pair.substring(idx + 1), "UTF-8"));
            }
        }
        return map;
    }

    private String readAllUtf8(InputStream is) throws IOException {
        return new String(readAllBytes(is), StandardCharsets.UTF_8);
    }

    private byte[] readAllBytes(InputStream is) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }

    private static final class FetchResult {
        final int status;
        final String contentType;
        final String finalUrl;
        final String body;
        FetchResult(int s, String ct, String f, String b) { status = s; contentType = ct; finalUrl = f; body = b; }
    }
}

using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;

namespace MdskTv.Services;

/// <summary>
/// High-performance streaming, playlist, and HLS manifest proxy service.
/// Eliminates CORS, mixed-content, redirect-resolution, and User-Agent restrictions for IPTV streams.
/// </summary>
public sealed partial class ProxyService
{
    private readonly IHttpClientFactory _httpClientFactory;

    public const string DefaultUserAgent = "VLC/3.0.20 LibVLC/3.0.20";

    private static readonly HashSet<string> HopByHopHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
        "TE", "Trailers", "Transfer-Encoding", "Upgrade", "Host", "Content-Length"
    };

    public ProxyService(IHttpClientFactory httpClientFactory)
    {
        _httpClientFactory = httpClientFactory;
    }

    public HttpClient CreateClient() => _httpClientFactory.CreateClient("IptvProxy");

    /// <summary>
    /// Fetches a playlist, API payload, or XMLTV EPG (including .gz decompression) as UTF-8 text.
    /// </summary>
    public async Task<(int StatusCode, string ContentType, string Body, string FinalUrl)> FetchTextAsync(
        string url,
        string? userAgent,
        string? referer,
        CancellationToken ct)
    {
        if (!TryValidateHttpUrl(url, out var uri))
        {
            throw new ArgumentException("URL invalide : seul HTTP/HTTPS est supporté.");
        }

        var client = CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Get, uri);
        ApplyUpstreamHeaders(request, userAgent, referer);

        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        var finalUrl = response.RequestMessage?.RequestUri?.ToString() ?? url;
        var contentType = response.Content.Headers.ContentType?.MediaType ?? "text/plain";

        await using var rawStream = await response.Content.ReadAsStreamAsync(ct);

        // Support gzipped XMLTV (.xml.gz) or gzipped playlists even when server omits Content-Encoding
        Stream readStream = rawStream;
        GZipStream? gzipStream = null;
        try
        {
            if (IsGzipUrlOrMediaType(finalUrl, contentType))
            {
                gzipStream = new GZipStream(rawStream, CompressionMode.Decompress);
                readStream = gzipStream;
                if (finalUrl.EndsWith(".xml.gz", StringComparison.OrdinalIgnoreCase))
                {
                    contentType = "application/xml";
                }
            }

            using var reader = new StreamReader(readStream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            var body = await reader.ReadToEndAsync(ct);
            return ((int)response.StatusCode, contentType, body, finalUrl);
        }
        finally
        {
            if (gzipStream is not null)
            {
                await gzipStream.DisposeAsync();
            }
        }
    }

    /// <summary>
    /// Streams video/audio/HLS manifests with HTTP Range support and automatic HLS URI rewriting.
    /// </summary>
    public async Task ProxyStreamAsync(
        HttpContext context,
        string url,
        string? userAgent,
        string? referer,
        bool rewriteHls = true)
    {
        if (!TryValidateHttpUrl(url, out var uri))
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            await context.Response.WriteAsync("Invalid stream URL.");
            return;
        }

        var ct = context.RequestAborted;
        var client = CreateClient();

        using var request = new HttpRequestMessage(HttpMethod.Get, uri);
        ApplyUpstreamHeaders(request, userAgent, referer);

        if (context.Request.Headers.TryGetValue("Range", out var rangeHeader) &&
            RangeHeaderValue.TryParse(rangeHeader.ToString(), out var parsedRange))
        {
            request.Headers.Range = parsedRange;
        }

        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        var finalUri = response.RequestMessage?.RequestUri ?? uri;
        var mediaType = response.Content.Headers.ContentType?.MediaType ?? string.Empty;

        context.Response.StatusCode = (int)response.StatusCode;
        context.Response.Headers.CacheControl = "no-store";

        var isHls = rewriteHls && IsHlsManifest(finalUri, mediaType);

        if (isHls && response.IsSuccessStatusCode)
        {
            var manifestText = await response.Content.ReadAsStringAsync(ct);
            // Double check it's actually an M3U/M3U8 manifest (some servers label TS as x-mpegurl or vice versa)
            if (manifestText.TrimStart().StartsWith("#EXTM3U", StringComparison.OrdinalIgnoreCase))
            {
                var rewritten = RewriteHlsManifest(manifestText, finalUri, userAgent, referer);
                context.Response.ContentType = "application/vnd.apple.mpegurl; charset=utf-8";
                await context.Response.WriteAsync(rewritten, ct);
                return;
            }

            // Not a text manifest (rare edge case): return raw bytes
            context.Response.ContentType = string.IsNullOrWhiteSpace(mediaType) ? "video/mp2t" : mediaType;
            await context.Response.WriteAsync(manifestText, ct);
            return;
        }

        // Copy relevant content headers for binary/VOD/live TS streams
        foreach (var header in response.Headers)
        {
            if (!HopByHopHeaders.Contains(header.Key))
            {
                context.Response.Headers[header.Key] = header.Value.ToArray();
            }
        }

        foreach (var header in response.Content.Headers)
        {
            if (header.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase) &&
                response.Content.Headers.ContentLength.HasValue)
            {
                context.Response.ContentLength = response.Content.Headers.ContentLength.Value;
            }
            else if (!HopByHopHeaders.Contains(header.Key))
            {
                context.Response.Headers[header.Key] = header.Value.ToArray();
            }
        }

        if (string.IsNullOrWhiteSpace(context.Response.ContentType))
        {
            context.Response.ContentType = InferContentType(finalUri, mediaType);
        }

        await using var upstreamStream = await response.Content.ReadAsStreamAsync(ct);
        var buffer = new byte[64 * 1024]; // 64KB chunking for low-latency live TS & smooth VOD
        int bytesRead;
        while ((bytesRead = await upstreamStream.ReadAsync(buffer, ct)) > 0)
        {
            await context.Response.Body.WriteAsync(buffer.AsMemory(0, bytesRead), ct);
            await context.Response.Body.FlushAsync(ct);
        }
    }

    /// <summary>
    /// Rewrites HLS playlist segment/variant/key URIs so every nested fetch stays routed through /api/stream.
    /// </summary>
    public static string RewriteHlsManifest(string manifest, Uri baseUri, string? userAgent, string? referer)
    {
        var sb = new StringBuilder(manifest.Length * 2);
        var lines = manifest.Replace("\r\n", "\n").Split('\n');

        foreach (var rawLine in lines)
        {
            var line = rawLine.TrimEnd('\r');
            var trimmed = line.Trim();

            if (string.IsNullOrEmpty(trimmed))
            {
                sb.Append('\n');
                continue;
            }

            if (trimmed.StartsWith('#'))
            {
                // Rewrite URI="..." inside tags like #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF
                if (trimmed.Contains("URI=\"", StringComparison.OrdinalIgnoreCase))
                {
                    var rewrittenTag = TagUriRegex().Replace(line, match =>
                    {
                        var innerUri = match.Groups[1].Value;
                        var proxied = BuildProxyStreamUrl(baseUri, innerUri, userAgent, referer);
                        return $"URI=\"{proxied}\"";
                    });
                    sb.Append(rewrittenTag).Append('\n');
                }
                else
                {
                    sb.Append(line).Append('\n');
                }
                continue;
            }

            // Media segment or child playlist URI line
            sb.Append(BuildProxyStreamUrl(baseUri, trimmed, userAgent, referer)).Append('\n');
        }

        return sb.ToString();
    }

    private static string BuildProxyStreamUrl(Uri baseUri, string relativeOrAbsolute, string? userAgent, string? referer)
    {
        if (!Uri.TryCreate(baseUri, relativeOrAbsolute, out var resolved))
        {
            return relativeOrAbsolute;
        }

        var qs = new StringBuilder("/api/stream?url=");
        qs.Append(Uri.EscapeDataString(resolved.ToString()));
        if (!string.IsNullOrWhiteSpace(userAgent))
        {
            qs.Append("&ua=").Append(Uri.EscapeDataString(userAgent));
        }
        if (!string.IsNullOrWhiteSpace(referer))
        {
            qs.Append("&ref=").Append(Uri.EscapeDataString(referer));
        }
        return qs.ToString();
    }

    public static bool TryValidateHttpUrl(string? url, out Uri uri)
    {
        uri = default!;
        if (string.IsNullOrWhiteSpace(url)) return false;
        if (!Uri.TryCreate(url.Trim(), UriKind.Absolute, out var parsed)) return false;
        if (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps) return false;
        uri = parsed;
        return true;
    }

    private static void ApplyUpstreamHeaders(HttpRequestMessage request, string? userAgent, string? referer)
    {
        var ua = string.IsNullOrWhiteSpace(userAgent) ? DefaultUserAgent : userAgent.Trim();
        request.Headers.TryAddWithoutValidation("User-Agent", ua);
        request.Headers.TryAddWithoutValidation("Accept", "*/*");
        if (!string.IsNullOrWhiteSpace(referer) && Uri.TryCreate(referer, UriKind.Absolute, out var refUri))
        {
            request.Headers.Referrer = refUri;
        }
    }

    private static bool IsGzipUrlOrMediaType(string url, string mediaType) =>
        url.EndsWith(".gz", StringComparison.OrdinalIgnoreCase) ||
        mediaType.Equals("application/gzip", StringComparison.OrdinalIgnoreCase) ||
        mediaType.Equals("application/x-gzip", StringComparison.OrdinalIgnoreCase);

    private static bool IsHlsManifest(Uri uri, string mediaType)
    {
        var path = uri.AbsolutePath;
        return path.EndsWith(".m3u8", StringComparison.OrdinalIgnoreCase) ||
               path.EndsWith(".m3u", StringComparison.OrdinalIgnoreCase) ||
               mediaType.Contains("mpegurl", StringComparison.OrdinalIgnoreCase);
    }

    private static string InferContentType(Uri uri, string fallback)
    {
        var path = uri.AbsolutePath.ToLowerInvariant();
        if (path.EndsWith(".ts")) return "video/mp2t";
        if (path.EndsWith(".mp4")) return "video/mp4";
        if (path.EndsWith(".mkv")) return "video/x-matroska";
        if (path.EndsWith(".webm")) return "video/webm";
        if (path.EndsWith(".mpd")) return "application/dash+xml";
        if (path.EndsWith(".aac")) return "audio/aac";
        if (path.EndsWith(".mp3")) return "audio/mpeg";
        return string.IsNullOrWhiteSpace(fallback) ? "application/octet-stream" : fallback;
    }

    [GeneratedRegex("URI=\"([^\"]+)\"", RegexOptions.IgnoreCase)]
    private static partial Regex TagUriRegex();
}

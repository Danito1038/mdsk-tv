using System.Net;
using System.Text.Json;

namespace MdskTv.Services;

/// <summary>
/// Client for Stalker Portal / Ministra / MAG IPTV portals (MAC-based authentication).
/// </summary>
public sealed class StalkerService
{
    private readonly IHttpClientFactory _httpClientFactory;

    private const string MagUserAgent =
        "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3";

    public StalkerService(IHttpClientFactory httpClientFactory)
    {
        _httpClientFactory = httpClientFactory;
    }

    public async Task<StalkerChannelsResult> FetchPortalChannelsAsync(string portalUrl, string macAddress, CancellationToken ct)
    {
        var basePortal = NormalizePortalUrl(portalUrl);
        var cleanMac = macAddress.Trim().ToUpperInvariant();
        var (endpoint, token) = await HandshakeAsync(basePortal, cleanMac, ct);

        // Fetch ITV genres and channels in parallel
        var genresTask = GetJsonAsync(endpoint, cleanMac, token, "type=itv&action=get_genres&JsHttpRequest=1-xml", ct);
        var channelsTask = GetJsonAsync(endpoint, cleanMac, token, "type=itv&action=get_all_channels&force_ch_link_check=&JsHttpRequest=1-xml", ct);

        await Task.WhenAll(genresTask, channelsTask);

        var genreMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (genresTask.Result.TryGetProperty("js", out var genresEl) && genresEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var g in genresEl.EnumerateArray())
            {
                var id = GetStringProp(g, "id");
                var title = GetStringProp(g, "title");
                if (!string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(title))
                {
                    genreMap[id] = title;
                }
            }
        }

        var channels = new List<StalkerChannelDto>();
        var channelsEl = channelsTask.Result.TryGetProperty("js", out var jsEl)
            ? (jsEl.TryGetProperty("data", out var dataEl) ? dataEl : jsEl)
            : default;

        if (channelsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var ch in channelsEl.EnumerateArray())
            {
                var cmd = GetStringProp(ch, "cmd");
                var name = GetStringProp(ch, "name");
                if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(cmd)) continue;

                var genreId = GetStringProp(ch, "tv_genre_id");
                var group = genreMap.TryGetValue(genreId, out var gName) ? gName : "Live TV";
                var logo = GetStringProp(ch, "logo");
                if (!string.IsNullOrEmpty(logo) && !logo.StartsWith("http", StringComparison.OrdinalIgnoreCase))
                {
                    var root = new Uri(endpoint).GetLeftPart(UriPartial.Authority);
                    logo = $"{root}/stalker_portal/misc/logos/320/{logo.TrimStart('/')}";
                }

                channels.Add(new StalkerChannelDto(
                    Id: GetStringProp(ch, "id"),
                    Number: GetStringProp(ch, "number"),
                    Name: name,
                    Group: group,
                    Logo: logo,
                    Cmd: cmd,
                    XmlTvId: GetStringProp(ch, "xmltv_id")
                ));
            }
        }

        return new StalkerChannelsResult(endpoint, token, channels);
    }

    public async Task<string> ResolveStreamLinkAsync(string portalUrl, string macAddress, string cmd, string? cachedToken, CancellationToken ct)
    {
        var basePortal = NormalizePortalUrl(portalUrl);
        var cleanMac = macAddress.Trim().ToUpperInvariant();
        var endpoint = basePortal;
        var token = cachedToken;

        if (string.IsNullOrWhiteSpace(token))
        {
            (endpoint, token) = await HandshakeAsync(basePortal, cleanMac, ct);
        }

        var encodedCmd = Uri.EscapeDataString(cmd);
        var doc = await GetJsonAsync(
            endpoint,
            cleanMac,
            token,
            $"type=itv&action=create_link&cmd={encodedCmd}&series=&forced_storage=0&disable_ad=0&download=0&force_ch_link_check=0&JsHttpRequest=1-xml",
            ct);

        if (doc.TryGetProperty("js", out var jsEl))
        {
            var resolvedCmd = GetStringProp(jsEl, "cmd");
            if (!string.IsNullOrWhiteSpace(resolvedCmd))
            {
                // Stalker often returns "ffmpeg http://..." or "auto http://..."
                var parts = resolvedCmd.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
                return parts.Length == 2 && parts[1].StartsWith("http", StringComparison.OrdinalIgnoreCase)
                    ? parts[1].Trim()
                    : resolvedCmd.Trim();
            }
        }

        // Fallback: extract direct URL if cmd already contains one
        var cmdParts = cmd.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
        if (cmdParts.Length == 2 && cmdParts[1].StartsWith("http", StringComparison.OrdinalIgnoreCase))
        {
            return cmdParts[1].Trim();
        }

        throw new InvalidOperationException("Le portail Stalker n'a pas renvoyé de lien de streaming valide.");
    }

    private async Task<(string Endpoint, string Token)> HandshakeAsync(string basePortal, string mac, CancellationToken ct)
    {
        var candidates = BuildCandidateEndpoints(basePortal);
        Exception? lastEx = null;

        foreach (var endpoint in candidates)
        {
            try
            {
                var doc = await GetJsonAsync(endpoint, mac, null, "type=stb&action=handshake&token=&JsHttpRequest=1-xml", ct);
                if (doc.TryGetProperty("js", out var jsEl))
                {
                    var token = GetStringProp(jsEl, "token");
                    if (!string.IsNullOrWhiteSpace(token))
                    {
                        // Also notify get_profile for portals requiring session initialization
                        try
                        {
                            await GetJsonAsync(endpoint, mac, token, "type=stb&action=get_profile&hd=1&ver=ImageDescription&num_banks=2&stb_type=MAG250&client_type=STB&JsHttpRequest=1-xml", ct);
                        }
                        catch { /* Some portals ignore get_profile */ }

                        return (endpoint, token);
                    }
                }
            }
            catch (Exception ex)
            {
                lastEx = ex;
            }
        }

        throw new InvalidOperationException($"Échec du handshake Stalker ({lastEx?.Message ?? "portail inaccessible"}).");
    }

    private async Task<JsonElement> GetJsonAsync(string endpoint, string mac, string? token, string query, CancellationToken ct)
    {
        var client = _httpClientFactory.CreateClient("IptvProxy");
        var separator = endpoint.Contains('?') ? '&' : '?';
        var fullUrl = $"{endpoint}{separator}{query}";

        using var request = new HttpRequestMessage(HttpMethod.Get, fullUrl);
        request.Headers.TryAddWithoutValidation("User-Agent", MagUserAgent);
        request.Headers.TryAddWithoutValidation("X-User-Agent", "Model: MAG250; Link: WiFi");
        request.Headers.TryAddWithoutValidation("Cookie", $"mac={Uri.EscapeDataString(mac)}; stb_lang=en; timezone=Europe/Paris");
        if (!string.IsNullOrWhiteSpace(token))
        {
            request.Headers.TryAddWithoutValidation("Authorization", $"Bearer {token}");
        }

        using var response = await client.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
        var json = await response.Content.ReadAsStringAsync(ct);
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    private static string NormalizePortalUrl(string portalUrl)
    {
        var trimmed = portalUrl.Trim().TrimEnd('/');
        if (!trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            trimmed = "http://" + trimmed;
        }
        return trimmed;
    }

    private static List<string> BuildCandidateEndpoints(string basePortal)
    {
        if (basePortal.EndsWith(".php", StringComparison.OrdinalIgnoreCase))
        {
            return [basePortal];
        }

        return
        [
            $"{basePortal}/portal.php",
            $"{basePortal}/stalker_portal/server/load.php",
            $"{basePortal}/c/portal.php",
            $"{basePortal}/server/load.php"
        ];
    }

    private static string GetStringProp(JsonElement el, string prop)
    {
        if (el.ValueKind != JsonValueKind.Object || !el.TryGetProperty(prop, out var val)) return string.Empty;
        return val.ValueKind switch
        {
            JsonValueKind.String => val.GetString() ?? string.Empty,
            JsonValueKind.Number => val.GetRawText(),
            _ => string.Empty
        };
    }
}

public sealed record StalkerChannelDto(
    string Id,
    string Number,
    string Name,
    string Group,
    string Logo,
    string Cmd,
    string XmlTvId);

public sealed record StalkerChannelsResult(
    string Endpoint,
    string Token,
    List<StalkerChannelDto> Channels);

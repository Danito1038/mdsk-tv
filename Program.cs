using System.Net;
using System.Text.Json;
using MdskTv.Services;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddHttpClient("IptvProxy", client =>
{
    client.Timeout = TimeSpan.FromSeconds(45);
})
.ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
{
    AllowAutoRedirect = true,
    MaxAutomaticRedirections = 10,
    AutomaticDecompression = DecompressionMethods.All,
    PooledConnectionLifetime = TimeSpan.FromMinutes(5),
    SslOptions =
    {
        RemoteCertificateValidationCallback = (_, _, _, _) => true
    }
});

builder.Services.AddSingleton<ProxyService>();
builder.Services.AddSingleton<StalkerService>();

var app = builder.Build();

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapGet("/api/health", () => Results.Ok(new
{
    app = "MDSK TV",
    version = "2.0.0",
    status = "ready",
    runtime = System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription
}));

app.MapGet("/api/fetch", async (
    string url,
    string? ua,
    string? @ref,
    ProxyService proxy,
    CancellationToken ct) =>
{
    try
    {
        var (status, contentType, body, finalUrl) = await proxy.FetchTextAsync(url, ua, @ref, ct);
        return Results.Ok(new
        {
            status,
            contentType,
            finalUrl,
            body
        });
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/fetch", async (
    FetchRequest req,
    ProxyService proxy,
    CancellationToken ct) =>
{
    try
    {
        var (status, contentType, body, finalUrl) = await proxy.FetchTextAsync(req.Url, req.UserAgent, req.Referer, ct);
        return Results.Ok(new
        {
            status,
            contentType,
            finalUrl,
            body
        });
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapGet("/api/stream", async (
    HttpContext ctx,
    string url,
    string? ua,
    string? @ref,
    bool? raw,
    ProxyService proxy) =>
{
    try
    {
        await proxy.ProxyStreamAsync(ctx, url, ua, @ref, rewriteHls: raw != true);
    }
    catch (OperationCanceledException)
    {
        // Client aborted stream (normal during rapid channel zapping)
    }
    catch (Exception ex) when (!ctx.Response.HasStarted)
    {
        ctx.Response.StatusCode = StatusCodes.Status502BadGateway;
        await ctx.Response.WriteAsJsonAsync(new { error = ex.Message });
    }
});

app.MapPost("/api/xtream", async (
    XtreamRequest req,
    ProxyService proxy,
    CancellationToken ct) =>
{
    try
    {
        var server = req.ServerUrl.Trim().TrimEnd('/');
        if (!server.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !server.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            server = "http://" + server;
        }

        var endpoint = req.Mode?.ToLowerInvariant() switch
        {
            "xmltv" => $"{server}/xmltv.php?username={Uri.EscapeDataString(req.Username)}&password={Uri.EscapeDataString(req.Password)}",
            "m3u" => $"{server}/get.php?username={Uri.EscapeDataString(req.Username)}&password={Uri.EscapeDataString(req.Password)}&type=m3u_plus&output=ts",
            _ => BuildXtreamPlayerApiUrl(server, req)
        };

        var (status, _, body, _) = await proxy.FetchTextAsync(endpoint, req.UserAgent, null, ct);
        if (status >= 400)
        {
            return Results.BadRequest(new { error = $"Le serveur Xtream a répondu avec le code HTTP {status}." });
        }

        if (req.Mode is "xmltv" or "m3u")
        {
            return Results.Ok(new { body });
        }

        using var doc = JsonDocument.Parse(body);
        return Results.Ok(doc.RootElement.Clone());
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/stalker/channels", async (
    StalkerConnectRequest req,
    StalkerService stalker,
    CancellationToken ct) =>
{
    try
    {
        var result = await stalker.FetchPortalChannelsAsync(req.PortalUrl, req.MacAddress, ct);
        return Results.Ok(result);
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/stalker/resolve", async (
    StalkerResolveRequest req,
    StalkerService stalker,
    CancellationToken ct) =>
{
    try
    {
        var streamUrl = await stalker.ResolveStreamLinkAsync(req.PortalUrl, req.MacAddress, req.Cmd, req.Token, ct);
        return Results.Ok(new { streamUrl });
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapFallbackToFile("index.html");

var urls = Environment.GetEnvironmentVariable("ASPNETCORE_URLS");
if (string.IsNullOrWhiteSpace(urls) && !args.Any(a => a.StartsWith("--urls", StringComparison.OrdinalIgnoreCase)))
{
    app.Urls.Add("http://localhost:5080");
}

app.Run();

static string BuildXtreamPlayerApiUrl(string server, XtreamRequest req)
{
    var url = $"{server}/player_api.php?username={Uri.EscapeDataString(req.Username)}&password={Uri.EscapeDataString(req.Password)}";
    if (!string.IsNullOrWhiteSpace(req.Action))
    {
        url += $"&action={Uri.EscapeDataString(req.Action)}";
    }
    if (!string.IsNullOrWhiteSpace(req.ExtraQuery))
    {
        url += "&" + req.ExtraQuery.TrimStart('&');
    }
    return url;
}

public sealed record FetchRequest(string Url, string? UserAgent = null, string? Referer = null);
public sealed record XtreamRequest(string ServerUrl, string Username, string Password, string? Action = null, string? ExtraQuery = null, string? Mode = null, string? UserAgent = null);
public sealed record StalkerConnectRequest(string PortalUrl, string MacAddress);
public sealed record StalkerResolveRequest(string PortalUrl, string MacAddress, string Cmd, string? Token = null);

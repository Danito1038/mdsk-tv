$DefaultUA = "VLC/3.0.20 LibVLC/3.0.20"
$MagUA = "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3"

function Get-ReasonPhrase([int]$code) {
    switch ($code) {
        200 { "OK" }
        206 { "Partial Content" }
        400 { "Bad Request" }
        404 { "Not Found" }
        502 { "Bad Gateway" }
        default { "OK" }
    }
}

function Send-HttpHead($stream, [int]$code, [string]$contentType, [long]$contentLength, [hashtable]$extraHeaders = @{}) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append("HTTP/1.1 $code $(Get-ReasonPhrase $code)`r`n")
    [void]$sb.Append("Access-Control-Allow-Origin: *`r`n")
    [void]$sb.Append("Connection: close`r`n")
    if ($contentType) { [void]$sb.Append("Content-Type: $contentType`r`n") }
    if ($contentLength -ge 0) { [void]$sb.Append("Content-Length: $contentLength`r`n") }
    foreach ($k in $extraHeaders.Keys) {
        [void]$sb.Append("${k}: $($extraHeaders[$k])`r`n")
    }
    [void]$sb.Append("`r`n")
    $hdrBytes = [System.Text.Encoding]::ASCII.GetBytes($sb.ToString())
    $stream.Write($hdrBytes, 0, $hdrBytes.Length)
}

function Write-Json($stream, [int]$code, $obj) {
    $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $ser.MaxJsonLength = 67108864
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($ser.Serialize($obj))
    Send-HttpHead $stream $code "application/json; charset=utf-8" $bytes.Length
    $stream.Write($bytes, 0, $bytes.Length)
}

function Parse-QueryString([string]$rawQuery) {
    $map = @{}
    if ([string]::IsNullOrWhiteSpace($rawQuery)) { return $map }
    foreach ($pair in ($rawQuery.TrimStart('?') -split '&')) {
        if ([string]::IsNullOrEmpty($pair)) { continue }
        $idx = $pair.IndexOf('=')
        if ($idx -ge 0) {
            $map[[Uri]::UnescapeDataString($pair.Substring(0, $idx))] = [Uri]::UnescapeDataString($pair.Substring($idx + 1).Replace('+', ' '))
        } else {
            $map[[Uri]::UnescapeDataString($pair)] = ""
        }
    }
    return $map
}

function Read-HttpRequest($stream) {
    $mem = New-Object System.IO.MemoryStream
    $buf = New-Object byte[] 4096
    $headerEnd = -1

    while ($headerEnd -lt 0) {
        $n = $stream.Read($buf, 0, $buf.Length)
        if ($n -le 0) { return $null }
        $mem.Write($buf, 0, $n)
        $arr = $mem.ToArray()
        for ($i = 0; $i -le $arr.Length - 4; $i++) {
            if ($arr[$i] -eq 13 -and $arr[$i+1] -eq 10 -and $arr[$i+2] -eq 13 -and $arr[$i+3] -eq 10) {
                $headerEnd = $i
                break
            }
        }
        if ($mem.Length -gt 65536) { return $null }
    }

    $allBytes = $mem.ToArray()
    $headerText = [System.Text.Encoding]::ASCII.GetString($allBytes, 0, $headerEnd)
    $lines = $headerText -split "`r`n"
    if ($lines.Count -eq 0) { return $null }

    $parts = $lines[0].Split(' ')
    if ($parts.Count -lt 2) { return $null }
    $method = $parts[0].ToUpperInvariant()
    $rawTarget = $parts[1]
    $qIdx = $rawTarget.IndexOf('?')
    $path = if ($qIdx -ge 0) { $rawTarget.Substring(0, $qIdx) } else { $rawTarget }
    $query = if ($qIdx -ge 0) { $rawTarget.Substring($qIdx) } else { "" }

    $headers = @{}
    for ($i = 1; $i -lt $lines.Count; $i++) {
        $colon = $lines[$i].IndexOf(':')
        if ($colon -gt 0) {
            $k = $lines[$i].Substring(0, $colon).Trim().ToLowerInvariant()
            $v = $lines[$i].Substring($colon + 1).Trim()
            $headers[$k] = $v
        }
    }

    $bodyBytes = New-Object byte[] 0
    if ($headers.ContainsKey("content-length")) {
        $cl = [int]$headers["content-length"]
        if ($cl -gt 0 -and $cl -le 16777216) {
            $bodyBytes = New-Object byte[] $cl
            $already = $allBytes.Length - ($headerEnd + 4)
            if ($already -gt 0) {
                $copy = [Math]::Min($already, $cl)
                [Array]::Copy($allBytes, $headerEnd + 4, $bodyBytes, 0, $copy)
            } else {
                $copy = 0
            }
            while ($copy -lt $cl) {
                $read = $stream.Read($bodyBytes, $copy, $cl - $copy)
                if ($read -le 0) { break }
                $copy += $read
            }
        }
    }

    return @{
        Method = $method
        Path = $path
        Query = $query
        Headers = $headers
        BodyText = [System.Text.Encoding]::UTF8.GetString($bodyBytes)
    }
}

function Invoke-FetchText([string]$url, [string]$ua, [string]$ref) {
    $uri = $null
    if (-not [Uri]::TryCreate($url.Trim(), [UriKind]::Absolute, [ref]$uri) -or ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https')) {
        throw "URL invalide : seul HTTP/HTTPS est supporté."
    }
    $msg = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $uri)
    $effectiveUa = if ([string]::IsNullOrWhiteSpace($ua)) { $DefaultUA } else { $ua.Trim() }
    [void]$msg.Headers.TryAddWithoutValidation("User-Agent", $effectiveUa)
    [void]$msg.Headers.TryAddWithoutValidation("Accept", "*/*")
    if (-not [string]::IsNullOrWhiteSpace($ref)) {
        $refUri = $null
        if ([Uri]::TryCreate($ref, [UriKind]::Absolute, [ref]$refUri)) { $msg.Headers.Referrer = $refUri }
    }

    $cts = [System.Threading.CancellationTokenSource]::new(25000)
    try {
        $resp = $HttpClient.SendAsync($msg, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cts.Token).GetAwaiter().GetResult()
    } finally { $cts.Dispose() }
    $finalUrl = if ($resp.RequestMessage -and $resp.RequestMessage.RequestUri) { $resp.RequestMessage.RequestUri.ToString() } else { $url }
    $ct = if ($resp.Content.Headers.ContentType) { $resp.Content.Headers.ContentType.MediaType } else { "text/plain" }
    $rawStream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $readStream = $rawStream
    $gz = $null
    if ($finalUrl.EndsWith(".gz", [StringComparison]::OrdinalIgnoreCase) -or $ct -match "gzip") {
        $gz = New-Object System.IO.Compression.GZipStream($rawStream, [System.IO.Compression.CompressionMode]::Decompress)
        $readStream = $gz
        if ($finalUrl.EndsWith(".xml.gz", [StringComparison]::OrdinalIgnoreCase)) { $ct = "application/xml" }
    }
    try {
        $sr = New-Object System.IO.StreamReader($readStream, [System.Text.Encoding]::UTF8, $true)
        $body = $sr.ReadToEnd()
    } finally {
        if ($gz) { $gz.Dispose() }
        $rawStream.Dispose()
        $resp.Dispose()
        $msg.Dispose()
    }
    return @{ status = [int]$resp.StatusCode; contentType = $ct; finalUrl = $finalUrl; body = $body }
}

function Build-ProxyStreamUrl([Uri]$baseUri, [string]$relOrAbs, [string]$ua, [string]$ref) {
    $resolved = $null
    if (-not [Uri]::TryCreate($baseUri, $relOrAbs, [ref]$resolved)) { return $relOrAbs }
    $qs = "/api/stream?url=" + [Uri]::EscapeDataString($resolved.ToString())
    if (-not [string]::IsNullOrWhiteSpace($ua)) { $qs += "&ua=" + [Uri]::EscapeDataString($ua) }
    if (-not [string]::IsNullOrWhiteSpace($ref)) { $qs += "&ref=" + [Uri]::EscapeDataString($ref) }
    return $qs
}

function Rewrite-HlsManifest([string]$manifest, [Uri]$baseUri, [string]$ua, [string]$ref) {
    $sb = New-Object System.Text.StringBuilder ($manifest.Length * 2)
    foreach ($rawLine in $manifest.Replace("`r`n", "`n").Split("`n")) {
        $line = $rawLine.TrimEnd("`r")
        $trimmed = $line.Trim()
        if ([string]::IsNullOrEmpty($trimmed)) { [void]$sb.Append("`n"); continue }
        if ($trimmed.StartsWith("#")) {
            if ($trimmed.IndexOf('URI="', [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $rewrittenTag = [regex]::Replace($line, 'URI="([^"]+)"', {
                    param($m)
                    'URI="' + (Build-ProxyStreamUrl $baseUri $m.Groups[1].Value $ua $ref) + '"'
                }, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
                [void]$sb.Append($rewrittenTag).Append("`n")
            } else {
                [void]$sb.Append($line).Append("`n")
            }
            continue
        }
        [void]$sb.Append((Build-ProxyStreamUrl $baseUri $trimmed $ua $ref)).Append("`n")
    }
    return $sb.ToString()
}

function Invoke-StalkerJson([string]$endpoint, [string]$mac, [string]$token, [string]$query) {
    $sep = if ($endpoint.Contains("?")) { "&" } else { "?" }
    $msg = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, "$endpoint$sep$query")
    [void]$msg.Headers.TryAddWithoutValidation("User-Agent", $MagUA)
    [void]$msg.Headers.TryAddWithoutValidation("X-User-Agent", "Model: MAG250; Link: WiFi")
    [void]$msg.Headers.TryAddWithoutValidation("Cookie", "mac=$([Uri]::EscapeDataString($mac)); stb_lang=en; timezone=Europe/Paris")
    if (-not [string]::IsNullOrWhiteSpace($token)) { [void]$msg.Headers.TryAddWithoutValidation("Authorization", "Bearer $token") }
    $resp = $HttpClient.SendAsync($msg).GetAwaiter().GetResult()
    $resp.EnsureSuccessStatusCode() | Out-Null
    $txt = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $resp.Dispose()
    $msg.Dispose()
    $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $ser.MaxJsonLength = 67108864
    return $ser.DeserializeObject($txt)
}

function Connect-Stalker([string]$portalUrl, [string]$mac) {
    $base = $portalUrl.Trim().TrimEnd('/')
    if ($base -notmatch '^https?://') { $base = "http://$base" }
    $candidates = if ($base.EndsWith(".php", [StringComparison]::OrdinalIgnoreCase)) { @($base) } else {
        @("$base/portal.php", "$base/stalker_portal/server/load.php", "$base/c/portal.php", "$base/server/load.php")
    }
    foreach ($ep in $candidates) {
        try {
            $doc = Invoke-StalkerJson $ep $mac "" "type=stb&action=handshake&token=&JsHttpRequest=1-xml"
            if ($doc -and $doc["js"] -and $doc["js"]["token"]) {
                $tok = [string]$doc["js"]["token"]
                try { Invoke-StalkerJson $ep $mac $tok "type=stb&action=get_profile&hd=1&ver=ImageDescription&num_banks=2&stb_type=MAG250&client_type=STB&JsHttpRequest=1-xml" | Out-Null } catch {}
                return @{ endpoint = $ep; token = $tok }
            }
        } catch {}
    }
    throw "Échec du handshake Stalker : portail inaccessible ou MAC refusée."
}

function Invoke-MdskClient($client) {
    $netStream = $client.GetStream()
    try {
        $req = Read-HttpRequest $netStream
        if (-not $req) { return }
        $path = $req.Path

        if ($req.Method -eq "OPTIONS") {
            Send-HttpHead $netStream 200 "text/plain" 0 @{ "Access-Control-Allow-Methods" = "GET, POST, OPTIONS"; "Access-Control-Allow-Headers" = "Content-Type, Range" }
            return
        }

        if ($path -eq "/api/health") {
            Write-Json $netStream 200 @{
                app = "MDSK TV"
                version = "2.3.0"
                status = "ready"
                lanUrl = $LanUrl
                runtime = "PowerShell " + $PSVersionTable.PSVersion.ToString()
            }
            return
        }

        if ($path -eq "/api/fetch") {
            if ($req.Method -eq "POST") {
                $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
                $body = if ($req.BodyText) { $ser.DeserializeObject($req.BodyText) } else { @{} }
                $url = [string]$body["url"]; $ua = [string]$body["userAgent"]; $ref = [string]$body["referer"]
            } else {
                $qs = Parse-QueryString $req.Query
                $url = [string]$qs["url"]; $ua = [string]$qs["ua"]; $ref = [string]$qs["ref"]
            }
            try { Write-Json $netStream 200 (Invoke-FetchText $url $ua $ref) }
            catch { Write-Json $netStream 400 @{ error = $_.Exception.Message } }
            return
        }

        if ($path -eq "/api/stream") {
            $qs = Parse-QueryString $req.Query
            $url = [string]$qs["url"]; $ua = [string]$qs["ua"]; $ref = [string]$qs["ref"]
            $rawMode = ([string]$qs["raw"]) -eq "true"

            $uri = $null
            if (-not [Uri]::TryCreate($url.Trim(), [UriKind]::Absolute, [ref]$uri) -or ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https')) {
                Write-Json $netStream 400 @{ error = "Invalid stream URL." }
                return
            }

            $msg = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $uri)
            $effectiveUa = if ([string]::IsNullOrWhiteSpace($ua)) { $DefaultUA } else { $ua.Trim() }
            [void]$msg.Headers.TryAddWithoutValidation("User-Agent", $effectiveUa)
            [void]$msg.Headers.TryAddWithoutValidation("Accept", "*/*")
            if (-not [string]::IsNullOrWhiteSpace($ref)) {
                $refUri = $null
                if ([Uri]::TryCreate($ref, [UriKind]::Absolute, [ref]$refUri)) { $msg.Headers.Referrer = $refUri }
            }
            if ($req.Headers.ContainsKey("range")) {
                [void]$msg.Headers.TryAddWithoutValidation("Range", $req.Headers["range"])
            }

            $cts = [System.Threading.CancellationTokenSource]::new(25000)
    try {
        $resp = $HttpClient.SendAsync($msg, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cts.Token).GetAwaiter().GetResult()
    } finally { $cts.Dispose() }
            try {
                $finalUri = if ($resp.RequestMessage -and $resp.RequestMessage.RequestUri) { $resp.RequestMessage.RequestUri } else { $uri }
                $mediaType = if ($resp.Content.Headers.ContentType) { $resp.Content.Headers.ContentType.MediaType } else { "" }

                $isHls = (-not $rawMode) -and (
                    $finalUri.AbsolutePath.EndsWith(".m3u8", [StringComparison]::OrdinalIgnoreCase) -or
                    $finalUri.AbsolutePath.EndsWith(".m3u", [StringComparison]::OrdinalIgnoreCase) -or
                    $mediaType -match "mpegurl"
                )

                if ($isHls -and $resp.IsSuccessStatusCode) {
                    $manifest = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                    if ($manifest.TrimStart().StartsWith("#EXTM3U", [StringComparison]::OrdinalIgnoreCase)) {
                        $rewritten = Rewrite-HlsManifest $manifest $finalUri $ua $ref
                        $bytes = [System.Text.Encoding]::UTF8.GetBytes($rewritten)
                        Send-HttpHead $netStream ([int]$resp.StatusCode) "application/vnd.apple.mpegurl; charset=utf-8" $bytes.Length @{ "Cache-Control" = "no-store" }
                        $netStream.Write($bytes, 0, $bytes.Length)
                        return
                    }
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($manifest)
                    $ctOut = if ($mediaType -and $mediaType -ne "application/octet-stream") { $mediaType } else {
                    switch -Regex ($finalUri.AbsolutePath.ToLowerInvariant()) {
                        '\.ts$' { "video/mp2t" }
                        '\.mp4$' { "video/mp4" }
                        '\.png$' { "image/png" }
                        '\.jpe?g$' { "image/jpeg" }
                        '\.webp$' { "image/webp" }
                        '\.svg$' { "image/svg+xml" }
                        '\.ico$' { "image/x-icon" }
                        default { "application/octet-stream" }
                    }
                }
                    Send-HttpHead $netStream ([int]$resp.StatusCode) $ctOut $bytes.Length @{ "Cache-Control" = "no-store" }
                    $netStream.Write($bytes, 0, $bytes.Length)
                    return
                }

                $extra = @{ "Cache-Control" = "no-store" }
                $cl = if ($resp.Content.Headers.ContentLength -ne $null) { [int64]$resp.Content.Headers.ContentLength } else { -1 }
                if ($resp.Content.Headers.ContentRange) { $extra["Content-Range"] = $resp.Content.Headers.ContentRange.ToString() }
                if ($resp.Headers.AcceptRanges) { $extra["Accept-Ranges"] = ($resp.Headers.AcceptRanges -join ", ") }
                $ctOut = if ($mediaType -and $mediaType -ne "application/octet-stream") { $mediaType } else {
                    switch -Regex ($finalUri.AbsolutePath.ToLowerInvariant()) {
                        '\.ts$' { "video/mp2t" }
                        '\.mp4$' { "video/mp4" }
                        '\.png$' { "image/png" }
                        '\.jpe?g$' { "image/jpeg" }
                        '\.webp$' { "image/webp" }
                        '\.svg$' { "image/svg+xml" }
                        '\.ico$' { "image/x-icon" }
                        default { "application/octet-stream" }
                    }
                }

                Send-HttpHead $netStream ([int]$resp.StatusCode) $ctOut $cl $extra
                $upStream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $buf = New-Object byte[] 32768
                while (($read = $upStream.Read($buf, 0, $buf.Length)) -gt 0) {
                    $netStream.Write($buf, 0, $read)
                }
            } finally {
                $resp.Dispose()
                $msg.Dispose()
            }
            return
        }

        if ($path -eq "/api/xtream" -and $req.Method -eq "POST") {
            try {
                $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
                $b = if ($req.BodyText) { $ser.DeserializeObject($req.BodyText) } else { @{} }
                $srv = ([string]$b["serverUrl"]).Trim().TrimEnd('/')
                if ($srv -notmatch '^https?://') { $srv = "http://$srv" }
                $u = [Uri]::EscapeDataString([string]$b["username"])
                $p = [Uri]::EscapeDataString([string]$b["password"])
                $mode = ([string]$b["mode"]).ToLowerInvariant()
                $ua = [string]$b["userAgent"]
                $ep = switch ($mode) {
                    "xmltv" { "$srv/xmltv.php?username=$u&password=$p" }
                    "m3u"   { "$srv/get.php?username=$u&password=$p&type=m3u_plus&output=ts" }
                    default {
                        $url = "$srv/player_api.php?username=$u&password=$p"
                        if (-not [string]::IsNullOrWhiteSpace([string]$b["action"])) { $url += "&action=" + [Uri]::EscapeDataString([string]$b["action"]) }
                        $extra = if (-not [string]::IsNullOrWhiteSpace([string]$b["ExtraQuery"])) { [string]$b["ExtraQuery"] } else { [string]$b["extraQuery"] }
                        if (-not [string]::IsNullOrWhiteSpace($extra)) { $url += "&" + $extra.TrimStart('&') }
                        $url
                    }
                }
                $fetched = Invoke-FetchText $ep $ua ""
                if ($fetched.status -ge 400) { Write-Json $netStream 400 @{ error = "Le serveur Xtream a répondu HTTP $($fetched.status)." }; return }
                if ($mode -eq "xmltv" -or $mode -eq "m3u") { Write-Json $netStream 200 @{ body = $fetched.body } }
                else {
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($fetched.body)
                    Send-HttpHead $netStream 200 "application/json; charset=utf-8" $bytes.Length
                    $netStream.Write($bytes, 0, $bytes.Length)
                }
            } catch { Write-Json $netStream 400 @{ error = $_.Exception.Message } }
            return
        }

        if ($path -eq "/api/stalker/channels" -and $req.Method -eq "POST") {
            try {
                $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
                $b = if ($req.BodyText) { $ser.DeserializeObject($req.BodyText) } else { @{} }
                $mac = ([string]$b["macAddress"]).Trim().ToUpperInvariant()
                $conn = Connect-Stalker ([string]$b["portalUrl"]) $mac
                $ep = $conn.endpoint; $tok = $conn.token
                $genresDoc = Invoke-StalkerJson $ep $mac $tok "type=itv&action=get_genres&JsHttpRequest=1-xml"
                $chDoc = Invoke-StalkerJson $ep $mac $tok "type=itv&action=get_all_channels&force_ch_link_check=&JsHttpRequest=1-xml"
                $genreMap = @{}
                if ($genresDoc["js"]) { foreach ($g in $genresDoc["js"]) { if ($g["id"] -and $g["title"]) { $genreMap[[string]$g["id"]] = [string]$g["title"] } } }
                $rawChannels = if ($chDoc["js"] -and $chDoc["js"]["data"]) { $chDoc["js"]["data"] } else { $chDoc["js"] }
                $rootAuth = ([Uri]$ep).GetLeftPart([System.UriPartial]::Authority)
                $channels = New-Object System.Collections.ArrayList
                if ($rawChannels) {
                    foreach ($ch in $rawChannels) {
                        $name = [string]$ch["name"]; $cmd = [string]$ch["cmd"]
                        if ([string]::IsNullOrWhiteSpace($name) -or [string]::IsNullOrWhiteSpace($cmd)) { continue }
                        $gid = [string]$ch["tv_genre_id"]
                        $grp = if ($genreMap.ContainsKey($gid)) { $genreMap[$gid] } else { "Live TV" }
                        $logo = [string]$ch["logo"]
                        if ($logo -and ($logo -notmatch '^https?://')) { $logo = "$rootAuth/stalker_portal/misc/logos/320/$($logo.TrimStart('/'))" }
                        [void]$channels.Add(@{ id = [string]$ch["id"]; number = [string]$ch["number"]; name = $name; group = $grp; logo = $logo; cmd = $cmd; xmlTvId = [string]$ch["xmltv_id"] })
                    }
                }
                Write-Json $netStream 200 @{ endpoint = $ep; token = $tok; channels = $channels }
            } catch { Write-Json $netStream 400 @{ error = $_.Exception.Message } }
            return
        }

        if ($path -eq "/api/stalker/resolve" -and $req.Method -eq "POST") {
            try {
                $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
                $b = if ($req.BodyText) { $ser.DeserializeObject($req.BodyText) } else { @{} }
                $mac = ([string]$b["macAddress"]).Trim().ToUpperInvariant()
                $portal = [string]$b["portalUrl"]; $cmd = [string]$b["cmd"]; $tok = [string]$b["token"]; $ep = $portal
                if ([string]::IsNullOrWhiteSpace($tok)) { $conn = Connect-Stalker $portal $mac; $ep = $conn.endpoint; $tok = $conn.token }
                $doc = Invoke-StalkerJson $ep $mac $tok "type=itv&action=create_link&cmd=$([Uri]::EscapeDataString($cmd))&series=&forced_storage=0&disable_ad=0&download=0&force_ch_link_check=0&JsHttpRequest=1-xml"
                $resolved = if ($doc["js"] -and $doc["js"]["cmd"]) { [string]$doc["js"]["cmd"] } else { $cmd }
                $parts = $resolved.Trim() -split '\s+', 2
                $finalUrl = if ($parts.Length -eq 2 -and $parts[1] -match '^https?://') { $parts[1].Trim() } else { $resolved.Trim() }
                Write-Json $netStream 200 @{ streamUrl = $finalUrl }
            } catch { Write-Json $netStream 400 @{ error = $_.Exception.Message } }
            return
        }

        $rel = $path.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
        if ([string]::IsNullOrWhiteSpace($rel)) { $rel = "index.html" }
        $fullPath = [System.IO.Path]::GetFullPath((Join-Path $WwwRoot $rel))
        if (-not $fullPath.StartsWith($WwwRoot, [StringComparison]::OrdinalIgnoreCase) -or -not [System.IO.File]::Exists($fullPath)) {
            $fullPath = Join-Path $WwwRoot "index.html"
        }

        $ext = [System.IO.Path]::GetExtension($fullPath).ToLowerInvariant()
        $mime = switch ($ext) {
            ".html" { "text/html; charset=utf-8" }
            ".css"  { "text/css; charset=utf-8" }
            ".js"   { "application/javascript; charset=utf-8" }
            ".json" { "application/json; charset=utf-8" }
            ".webmanifest" { "application/manifest+json; charset=utf-8" }
            ".svg"  { "image/svg+xml" }
            ".png"  { "image/png" }
            ".jpg"  { "image/jpeg" }
            ".jpeg" { "image/jpeg" }
            ".webp" { "image/webp" }
            ".ico"  { "image/x-icon" }
            default { "application/octet-stream" }
        }

        $fileBytes = [System.IO.File]::ReadAllBytes($fullPath)
        Send-HttpHead $netStream 200 $mime $fileBytes.Length @{ "Cache-Control" = "no-cache" }
        $netStream.Write($fileBytes, 0, $fileBytes.Length)
    } catch {
        [Console]::Error.WriteLine("[MDSK-TV Error] $($_.Exception.Message)")
    } finally {
        try { $netStream.Flush() } catch {}
        try { $client.Close() } catch {}
    }
}

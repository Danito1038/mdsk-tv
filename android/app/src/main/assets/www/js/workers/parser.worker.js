/**
 * MDSK TV - Universal Playlist & XMLTV EPG Web Worker
 * Parses M3U/M3U8, PLS, XSPF, JSON, TXT/CSV, and XMLTV off the main thread for 60fps UI fluidity.
 */

const SERIES_HINT_RE = /s\d{1,2}\s*e\d{1,2}|saison\s*\d+|season\s*\d+|episode\s*\d+|\bep\.?\s*\d+/i;
const VOD_EXT_RE = /\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v)(\?|$)/i;
const VOD_GROUP_RE = /\b(vod|film|films|movie|movies|cinema|cinéma|4k movies|box\s*office)\b/i;
const SERIES_GROUP_RE = /\b(serie|series|séries|tv\s*shows|anime|netflix|disney\+|prime)\b/i;

self.onmessage = (event) => {
    const { id, action, payload } = event.data;
    try {
        if (action === 'parsePlaylist') {
            const result = parseAnyPlaylist(payload.text, payload.options || {});
            self.postMessage({ id, ok: true, result });
        } else if (action === 'parseXmltv') {
            const result = parseXmltv(payload.text);
            self.postMessage({ id, ok: true, result });
        } else {
            throw new Error(`Action worker inconnue: ${action}`);
        }
    } catch (err) {
        self.postMessage({ id, ok: false, error: err?.message || String(err) });
    }
};

function detectFormat(text, hint = 'auto') {
    if (hint && hint !== 'auto') return hint;
    const trimmed = text.trimStart();
    if (!trimmed) return 'unknown';

    if (trimmed.startsWith('#EXTM3U') || trimmed.includes('#EXTINF:')) return 'm3u';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
    if (/^\[playlist\]/im.test(trimmed) || /^File\d+=/im.test(trimmed)) return 'pls';
    if (trimmed.startsWith('<') && (trimmed.includes('<playlist') || trimmed.includes('<trackList'))) return 'xspf';
    if (trimmed.startsWith('<') && (trimmed.includes('<tv') || trimmed.includes('<programme'))) return 'xmltv';
    return 'txt';
}

function parseAnyPlaylist(rawText, options) {
    const text = (rawText || '').replace(/^\uFEFF/, '');
    const format = detectFormat(text, options.format || 'auto');
    const playlistId = options.playlistId || `pl_${Date.now()}`;

    let rawItems = [];
    let epgUrl = '';

    if (format === 'm3u') {
        const parsed = parseM3U(text, playlistId);
        rawItems = parsed.items;
        epgUrl = parsed.epgUrl;
    } else if (format === 'pls') {
        rawItems = parsePLS(text, playlistId);
    } else if (format === 'xspf') {
        rawItems = parseXSPF(text, playlistId);
    } else if (format === 'json') {
        rawItems = parseJSONPlaylist(text, playlistId);
    } else if (format === 'txt') {
        rawItems = parseTXT(text, playlistId);
    } else {
        throw new Error('Format de playlist non reconnu.');
    }

    // Classify items into Live / Movie / Series + compute category summaries
    const live = [];
    const movies = [];
    const series = [];
    const categories = { live: new Map(), movie: new Map(), series: new Map() };

    for (let i = 0; i < rawItems.length; i++) {
        const item = rawItems[i];
        const kind = classifyItem(item);
        item.kind = kind;
        item.index = i;

        const grp = item.group || 'Général';
        if (kind === 'movie') {
            movies.push(item);
            categories.movie.set(grp, (categories.movie.get(grp) || 0) + 1);
        } else if (kind === 'series') {
            series.push(item);
            categories.series.set(grp, (categories.series.get(grp) || 0) + 1);
        } else {
            live.push(item);
            categories.live.set(grp, (categories.live.get(grp) || 0) + 1);
        }
    }

    return {
        format,
        epgUrl,
        totalCount: rawItems.length,
        live,
        movies,
        series,
        categories: {
            live: Array.from(categories.live, ([name, count]) => ({ name, count })),
            movie: Array.from(categories.movie, ([name, count]) => ({ name, count })),
            series: Array.from(categories.series, ([name, count]) => ({ name, count }))
        }
    };
}

function classifyItem(item) {
    if (item.kind === 'live' || item.kind === 'movie' || item.kind === 'series') return item.kind;
    const url = item.url || '';
    const group = item.group || '';
    const name = item.name || '';

    if (/\/series\//i.test(url) || SERIES_GROUP_RE.test(group) || SERIES_HINT_RE.test(name)) {
        return 'series';
    }
    if (/\/movie\//i.test(url) || VOD_GROUP_RE.test(group) || VOD_EXT_RE.test(url)) {
        return 'movie';
    }
    return 'live';
}

function parseM3U(text, playlistId) {
    const lines = text.split(/\r?\n/);
    const items = [];
    let epgUrl = '';

    let current = null;
    let pendingGroup = '';
    let pendingUa = '';
    let pendingRef = '';

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        if (line.startsWith('#EXTM3U')) {
            const tvGuideMatch = line.match(/(?:x-tvg-url|url-tvg)="([^"]+)"/i);
            if (tvGuideMatch) epgUrl = tvGuideMatch[1].trim();
            continue;
        }

        if (line.startsWith('#EXTINF:')) {
            const commaIdx = findExtinfComma(line);
            const metaPart = commaIdx >= 0 ? line.slice(8, commaIdx) : line.slice(8);
            const titlePart = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';

            const attrs = parseM3uAttributes(metaPart);
            const name = titlePart || attrs['tvg-name'] || 'Chaîne sans nom';

            current = {
                id: `${playlistId}_m3u_${items.length}`,
                playlistId,
                name,
                url: '',
                logo: attrs['tvg-logo'] || attrs['logo'] || '',
                group: attrs['group-title'] || pendingGroup || 'Général',
                tvgId: attrs['tvg-id'] || '',
                tvgName: attrs['tvg-name'] || name,
                country: attrs['tvg-country'] || '',
                language: attrs['tvg-language'] || '',
                catchup: attrs['catchup'] || '',
                catchupDays: Number(attrs['catchup-days'] || 0),
                userAgent: attrs['user-agent'] || pendingUa || '',
                referer: pendingRef || ''
            };
            continue;
        }

        if (line.startsWith('#EXTGRP:')) {
            const grp = line.slice(8).trim();
            if (current) current.group = grp || current.group;
            else pendingGroup = grp;
            continue;
        }

        if (line.startsWith('#EXTVLCOPT:')) {
            const opt = line.slice(11).trim();
            if (opt.toLowerCase().startsWith('http-user-agent=')) {
                const ua = opt.slice(16).trim();
                if (current) current.userAgent = ua;
                else pendingUa = ua;
            } else if (opt.toLowerCase().startsWith('http-referrer=')) {
                const ref = opt.slice(14).trim();
                if (current) current.referer = ref;
                else pendingRef = ref;
            }
            continue;
        }

        if (line.startsWith('#')) {
            continue;
        }

        // URL line
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(line)) {
            if (current) {
                current.url = line;
                items.push(current);
                current = null;
            } else {
                items.push({
                    id: `${playlistId}_m3u_${items.length}`,
                    playlistId,
                    name: inferNameFromUrl(line, items.length + 1),
                    url: line,
                    logo: '',
                    group: pendingGroup || 'Flux Directs',
                    tvgId: '',
                    userAgent: pendingUa,
                    referer: pendingRef
                });
            }
            pendingUa = '';
            pendingRef = '';
        }
    }

    return { items, epgUrl };
}

function findExtinfComma(line) {
    let inQuotes = false;
    for (let i = 8; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (ch === ',' && !inQuotes) return i;
    }
    return -1;
}

function parseM3uAttributes(meta) {
    const attrs = {};
    const re = /([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(meta)) !== null) {
        attrs[m[1].toLowerCase()] = m[2].trim();
    }
    return attrs;
}

function parsePLS(text, playlistId) {
    const lines = text.split(/\r?\n/);
    const files = new Map();
    const titles = new Map();

    for (const raw of lines) {
        const line = raw.trim();
        const fileMatch = line.match(/^File(\d+)\s*=\s*(.+)$/i);
        if (fileMatch) {
            files.set(fileMatch[1], fileMatch[2].trim());
            continue;
        }
        const titleMatch = line.match(/^Title(\d+)\s*=\s*(.+)$/i);
        if (titleMatch) {
            titles.set(titleMatch[1], titleMatch[2].trim());
        }
    }

    const items = [];
    for (const [idx, url] of files.entries()) {
        items.push({
            id: `${playlistId}_pls_${items.length}`,
            playlistId,
            name: titles.get(idx) || inferNameFromUrl(url, items.length + 1),
            url,
            logo: '',
            group: 'Playlist PLS',
            tvgId: ''
        });
    }
    return items;
}

function parseXSPF(text, playlistId) {
    const items = [];
    const trackRe = /<track\b[^>]*>([\s\S]*?)<\/track>/gi;
    let match;
    while ((match = trackRe.exec(text)) !== null) {
        const block = match[1];
        const url = decodeXmlEntities(extractTag(block, 'location'));
        if (!url) continue;
        const title = decodeXmlEntities(extractTag(block, 'title')) || inferNameFromUrl(url, items.length + 1);
        const logo = decodeXmlEntities(extractTag(block, 'image'));
        const album = decodeXmlEntities(extractTag(block, 'album')) || decodeXmlEntities(extractTag(block, 'creator')) || 'Playlist XSPF';

        items.push({
            id: `${playlistId}_xspf_${items.length}`,
            playlistId,
            name: title,
            url,
            logo,
            group: album,
            tvgId: ''
        });
    }
    return items;
}

function parseJSONPlaylist(text, playlistId) {
    const data = JSON.parse(text);
    const list = Array.isArray(data)
        ? data
        : (data.channels || data.items || data.streams || data.playlist || []);

    if (!Array.isArray(list)) {
        throw new Error('Structure JSON invalide : tableau de chaînes introuvable.');
    }

    const items = [];
    for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const url = entry.url || entry.stream_url || entry.streamUrl || entry.link || entry.src;
        if (!url || typeof url !== 'string') continue;

        const name = entry.name || entry.title || entry.channel || entry.tvg_name || inferNameFromUrl(url, items.length + 1);
        const group = entry.group || entry.category || entry.group_title ||
            (Array.isArray(entry.categories) ? entry.categories[0] : '') || 'Playlist JSON';
        const logo = entry.logo || entry.tvg_logo || entry.icon || entry.image || '';

        items.push({
            id: `${playlistId}_json_${items.length}`,
            playlistId,
            name: String(name),
            url: url.trim(),
            logo: String(logo || ''),
            group: String(group || 'Playlist JSON'),
            tvgId: String(entry.tvg_id || entry.tvgId || entry.epg_id || entry.id || ''),
            kind: entry.kind || entry.type || undefined
        });
    }
    return items;
}

function parseTXT(text, playlistId) {
    const lines = text.split(/\r?\n/);
    const items = [];
    let currentGroup = 'Liste Texte';

    for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('//') || line.startsWith('#')) {
            if (line.startsWith('#GROUP:')) {
                currentGroup = line.slice(7).trim() || currentGroup;
            }
            continue;
        }

        // Format: Name,URL or Name|URL or Name;URL
        const sepMatch = line.match(/^(.+?)\s*[,|;]\s*([a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+)$/);
        if (sepMatch) {
            items.push({
                id: `${playlistId}_txt_${items.length}`,
                playlistId,
                name: sepMatch[1].trim(),
                url: sepMatch[2].trim(),
                logo: '',
                group: currentGroup,
                tvgId: ''
            });
            continue;
        }

        // Pure URL line
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+$/.test(line)) {
            items.push({
                id: `${playlistId}_txt_${items.length}`,
                playlistId,
                name: inferNameFromUrl(line, items.length + 1),
                url: line,
                logo: '',
                group: currentGroup,
                tvgId: ''
            });
        }
    }
    return items;
}

/**
 * Parses XMLTV EPG data efficiently using regex streaming (supports 100k+ programmes).
 * Keeps programs within [-6h, +48h] of now to keep memory lean and lookup instant.
 */
function parseXmltv(xmlText) {
    const now = Date.now();
    const minTime = now - 6 * 3600 * 1000;
    const maxTime = now + 48 * 3600 * 1000;

    const channels = {};
    const chRe = /<channel\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/channel>/gi;
    let m;
    while ((m = chRe.exec(xmlText)) !== null) {
        const chId = decodeXmlEntities(m[1]);
        const name = decodeXmlEntities(extractTag(m[2], 'display-name'));
        if (chId) {
            channels[chId.toLowerCase()] = name || chId;
        }
    }

    const programmes = {};
    const progRe = /<programme\s+([^>]+)>([\s\S]*?)<\/programme>/gi;
    let count = 0;

    while ((m = progRe.exec(xmlText)) !== null) {
        const attrs = m[1];
        const body = m[2];
        const startStr = extractAttr(attrs, 'start');
        const stopStr = extractAttr(attrs, 'stop');
        const chId = decodeXmlEntities(extractAttr(attrs, 'channel')).toLowerCase();
        if (!chId || !startStr) continue;

        const start = parseXmltvDate(startStr);
        const stop = stopStr ? parseXmltvDate(stopStr) : start + 3600 * 1000;
        if (!start || stop < minTime || start > maxTime) continue;

        const title = decodeXmlEntities(extractTag(body, 'title')) || 'Programme';
        const desc = decodeXmlEntities(extractTag(body, 'desc')) || '';
        const category = decodeXmlEntities(extractTag(body, 'category')) || '';

        if (!programmes[chId]) programmes[chId] = [];
        programmes[chId].push({ start, stop, title, desc, category });
        count++;
    }

    for (const key of Object.keys(programmes)) {
        programmes[key].sort((a, b) => a.start - b.start);
    }

    return { channels, programmes, count };
}

function parseXmltvDate(str) {
    // Format: 20261207193000 +0100 or 20261207193000
    const m = str.trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/);
    if (!m) return 0;
    const year = Number(m[1]);
    const month = Number(m[2]) - 1;
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const min = Number(m[5]);
    const sec = Number(m[6] || 0);

    let utc = Date.UTC(year, month, day, hour, min, sec);
    if (m[7]) {
        const sign = m[7][0] === '-' ? -1 : 1;
        const tzH = Number(m[7].slice(1, 3));
        const tzM = Number(m[7].slice(3, 5));
        utc -= sign * (tzH * 60 + tzM) * 60 * 1000;
    }
    return utc;
}

function extractTag(block, tag) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = block.match(re);
    return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
}

function extractAttr(attrs, name) {
    const re = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i');
    const m = attrs.match(re);
    return m ? m[1].trim() : '';
}

function decodeXmlEntities(str) {
    if (!str) return '';
    return str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function inferNameFromUrl(url, index) {
    try {
        const u = new URL(url);
        const last = u.pathname.split('/').filter(Boolean).pop();
        if (last) {
            return decodeURIComponent(last.replace(/\.(m3u8?|ts|mp4|mkv|mpd|aac|mp3)$/i, '')) || `Flux #${index}`;
        }
    } catch { /* ignore */ }
    return `Flux #${index}`;
}

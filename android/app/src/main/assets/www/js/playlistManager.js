/**
 * MDSK TV - Universal Playlist & EPG Manager
 * Coordinates Worker parsing, Xtream Codes API, Stalker Portals, and XMLTV EPG.
 */

export class PlaylistManager {
    constructor() {
        this.worker = new Worker('/js/workers/parser.worker.js');
        this._pending = new Map();
        this._seq = 0;

        this.worker.onmessage = (ev) => {
            const { id, ok, result, error } = ev.data;
            const job = this._pending.get(id);
            if (!job) return;
            this._pending.delete(id);
            if (ok) job.resolve(result);
            else job.reject(new Error(error));
        };

        this.playlists = [];
        this.epg = { channels: {}, programmes: {}, updatedAt: 0 };
        this.hasBackendProxy = true;
    }

    runWorker(action, payload) {
        return new Promise((resolve, reject) => {
            const id = ++this._seq;
            this._pending.set(id, { resolve, reject });
            this.worker.postMessage({ id, action, payload });
        });
    }

    /**
     * Detects if a URL is an Xtream Codes get.php link and extracts credentials.
     */
    static tryParseXtreamFromUrl(urlStr) {
        try {
            const u = new URL(urlStr.trim());
            const user = u.searchParams.get('username');
            const pass = u.searchParams.get('password');
            if (user && pass && /get\.php/i.test(u.pathname)) {
                return {
                    serverUrl: `${u.protocol}//${u.host}`,
                    username: user,
                    password: pass
                };
            }
        } catch { /* ignore */ }
        return null;
    }

    async fetchTextViaProxy(url, userAgent = '', referer = '') {
        if (this.hasBackendProxy) {
            try {
                const res = await fetch('/api/fetch', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url, userAgent, referer })
                });
                if (res.status !== 404 && res.status !== 405) {
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.error || `Erreur HTTP ${res.status}`);
                    return data;
                }
            } catch (err) {
                if (!/404|405|Failed to fetch/i.test(err.message || '')) throw err;
            }
        }
        const directRes = await fetch(url);
        if (!directRes.ok) throw new Error(`HTTP ${directRes.status}`);
        return { status: directRes.status, finalUrl: url, body: await directRes.text() };
    }

    async addUrlOrTextPlaylist({ name, url, rawText, format = 'auto', userAgent = '', referer = '' }) {
        const playlistId = `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        let text = rawText || '';
        let sourceLabel = 'Fichier / Texte';

        if (url) {
            sourceLabel = url;
            const fetched = await this.fetchTextViaProxy(url, userAgent, referer);
            text = fetched.body;
        }

        if (!text || !text.trim()) {
            throw new Error('La playlist est vide.');
        }

        const parsed = await this.runWorker('parsePlaylist', {
            text,
            options: { format, playlistId }
        });

        // Stamp custom UA/referer onto items if configured on playlist
        if (userAgent || referer) {
            const stamp = (arr) => {
                for (const item of arr) {
                    if (!item.userAgent && userAgent) item.userAgent = userAgent;
                    if (!item.referer && referer) item.referer = referer;
                }
            };
            stamp(parsed.live);
            stamp(parsed.movies);
            stamp(parsed.series);
        }

        const playlist = {
            id: playlistId,
            name: name || `Playlist ${parsed.format.toUpperCase()}`,
            type: parsed.format,
            source: sourceLabel,
            url: url || '',
            userAgent,
            referer,
            epgUrl: parsed.epgUrl || '',
            enabled: true,
            addedAt: Date.now(),
            updatedAt: Date.now(),
            live: parsed.live,
            movies: parsed.movies,
            series: parsed.series,
            categories: parsed.categories,
            totalCount: parsed.totalCount
        };

        return playlist;
    }

    async addXtreamPlaylist({ name, serverUrl, username, password, userAgent = '' }) {
        const playlistId = `xt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const cleanServer = serverUrl.trim().replace(/\/+$/, '');
        const base = /^https?:\/\//i.test(cleanServer) ? cleanServer : `http://${cleanServer}`;

        const callXtream = async (action = null) => {
            if (!this.hasBackendProxy) {
                let u = `${base}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
                if (action) u += `&action=${encodeURIComponent(action)}`;
                const r = await fetch(u);
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.json();
            }
            const res = await fetch('/api/xtream', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ serverUrl: base, username, password, action, userAgent })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Connexion Xtream impossible.');
            return data;
        };

        const authInfo = await callXtream(null);
        if (!authInfo?.user_info || authInfo.user_info.auth === 0) {
            throw new Error(authInfo?.user_info?.message || 'Identifiants Xtream invalides.');
        }

        const [liveCats, liveStreams, vodCats, vodStreams, seriesCats, seriesList] = await Promise.all([
            callXtream('get_live_categories').catch(() => []),
            callXtream('get_live_streams').catch(() => []),
            callXtream('get_vod_categories').catch(() => []),
            callXtream('get_vod_streams').catch(() => []),
            callXtream('get_series_categories').catch(() => []),
            callXtream('get_series').catch(() => [])
        ]);

        const mapCat = (cats) => {
            const m = new Map();
            if (Array.isArray(cats)) {
                for (const c of cats) m.set(String(c.category_id), c.category_name);
            }
            return m;
        };

        const liveCatMap = mapCat(liveCats);
        const vodCatMap = mapCat(vodCats);
        const seriesCatMap = mapCat(seriesCats);

        const live = Array.isArray(liveStreams) ? liveStreams.map((s, idx) => ({
            id: `${playlistId}_live_${s.stream_id ?? idx}`,
            playlistId,
            kind: 'live',
            name: s.name || `Chaîne ${idx + 1}`,
            url: `${base}/live/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${s.stream_id}.m3u8`,
            fallbackTsUrl: `${base}/live/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${s.stream_id}.ts`,
            logo: s.stream_icon || '',
            group: liveCatMap.get(String(s.category_id)) || 'Live TV',
            tvgId: s.epg_channel_id || '',
            catchup: s.tv_archive ? 'default' : '',
            catchupDays: Number(s.tv_archive_duration || 0),
            userAgent
        })) : [];

        const movies = Array.isArray(vodStreams) ? vodStreams.map((m, idx) => {
            const ext = m.container_extension || 'mp4';
            return {
                id: `${playlistId}_vod_${m.stream_id ?? idx}`,
                playlistId,
                kind: 'movie',
                name: m.name || `Film ${idx + 1}`,
                url: `${base}/movie/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${m.stream_id}.${ext}`,
                logo: m.stream_icon || '',
                group: vodCatMap.get(String(m.category_id)) || 'Films VOD',
                rating: m.rating || '',
                added: m.added || '',
                streamId: m.stream_id,
                userAgent
            };
        }) : [];

        const series = Array.isArray(seriesList) ? seriesList.map((sr, idx) => ({
            id: `${playlistId}_ser_${sr.series_id ?? idx}`,
            playlistId,
            kind: 'series',
            isSeriesContainer: true,
            seriesId: sr.series_id,
            name: sr.name || `Série ${idx + 1}`,
            url: '',
            logo: sr.cover || '',
            backdrop: Array.isArray(sr.backdrop_path) ? sr.backdrop_path[0] : (sr.backdrop_path || ''),
            plot: sr.plot || '',
            cast: sr.cast || '',
            genre: sr.genre || '',
            rating: sr.rating || '',
            group: seriesCatMap.get(String(sr.category_id)) || 'Séries',
            xtreamAuth: { serverUrl: base, username, password, userAgent }
        })) : [];

        return {
            id: playlistId,
            name: name || `Xtream (${username})`,
            type: 'xtream',
            source: base,
            xtream: { serverUrl: base, username, password, userAgent },
            accountInfo: authInfo.user_info,
            serverInfo: authInfo.server_info,
            epgUrl: `${base}/xmltv.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`,
            enabled: true,
            addedAt: Date.now(),
            updatedAt: Date.now(),
            live,
            movies,
            series,
            categories: {
                live: summarizeCategories(live),
                movie: summarizeCategories(movies),
                series: summarizeCategories(series)
            },
            totalCount: live.length + movies.length + series.length
        };
    }

    async fetchXtreamSeriesEpisodes(seriesItem) {
        const auth = seriesItem.xtreamAuth;
        if (!auth) return [];
        const res = await fetch('/api/xtream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                serverUrl: auth.serverUrl,
                username: auth.username,
                password: auth.password,
                action: 'get_series_info',
                ExtraQuery: `series_id=${seriesItem.seriesId}`,
                userAgent: auth.userAgent
            })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Impossible de charger les épisodes.');

        const seasons = {};
        const episodesObj = data.episodes || {};
        for (const [seasonNum, epList] of Object.entries(episodesObj)) {
            if (!Array.isArray(epList)) continue;
            seasons[seasonNum] = epList.map((ep) => {
                const ext = ep.container_extension || 'mp4';
                return {
                    id: `${seriesItem.id}_s${seasonNum}_e${ep.episode_num || ep.id}`,
                    playlistId: seriesItem.playlistId,
                    kind: 'series',
                    name: `${seriesItem.name} - S${String(seasonNum).padStart(2, '0')}E${String(ep.episode_num || 1).padStart(2, '0')} ${ep.title || ''}`.trim(),
                    episodeTitle: ep.title || `Épisode ${ep.episode_num}`,
                    episodeNum: ep.episode_num,
                    seasonNum,
                    duration: ep.info?.duration || '',
                    plot: ep.info?.plot || '',
                    logo: ep.info?.movie_image || seriesItem.logo,
                    group: seriesItem.group,
                    url: `${auth.serverUrl}/series/${encodeURIComponent(auth.username)}/${encodeURIComponent(auth.password)}/${ep.id}.${ext}`,
                    userAgent: auth.userAgent || ''
                };
            });
        }
        return { info: data.info || {}, seasons };
    }

    async addStalkerPlaylist({ name, portalUrl, macAddress }) {
        const playlistId = `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const res = await fetch('/api/stalker/channels', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ portalUrl, macAddress })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Connexion portail Stalker impossible.');

        const live = (data.channels || []).map((ch, idx) => ({
            id: `${playlistId}_stk_${ch.id || idx}`,
            playlistId,
            kind: 'live',
            name: ch.name,
            logo: ch.logo || '',
            group: ch.group || 'Stalker TV',
            tvgId: ch.xmlTvId || '',
            url: '',
            stalker: {
                portalUrl: data.endpoint || portalUrl,
                macAddress,
                cmd: ch.cmd,
                token: data.token
            }
        }));

        return {
            id: playlistId,
            name: name || `Stalker (${macAddress})`,
            type: 'stalker',
            source: portalUrl,
            stalker: { portalUrl: data.endpoint || portalUrl, macAddress },
            epgUrl: '',
            enabled: true,
            addedAt: Date.now(),
            updatedAt: Date.now(),
            live,
            movies: [],
            series: [],
            categories: { live: summarizeCategories(live), movie: [], series: [] },
            totalCount: live.length
        };
    }

    async resolveStalkerUrl(item) {
        if (!item.stalker) return item.url;
        const res = await fetch('/api/stalker/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(item.stalker)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Erreur résolution flux Stalker.');
        return data.streamUrl;
    }

    async loadXmltvFromUrl(url) {
        const fetched = await this.fetchTextViaProxy(url);
        const parsed = await this.runWorker('parseXmltv', { text: fetched.body });
        this.epg = { ...parsed, updatedAt: Date.now() };
        return this.epg;
    }

    async loadXmltvFromText(xmlText) {
        const parsed = await this.runWorker('parseXmltv', { text: xmlText });
        this.epg = { ...parsed, updatedAt: Date.now() };
        return this.epg;
    }

    getNowNext(item) {
        if (!item || !this.epg?.programmes) return null;
        const key = (item.tvgId || item.tvgName || item.name || '').toLowerCase().trim();
        const progs = this.epg.programmes[key];
        if (!progs || progs.length === 0) return null;

        const now = Date.now();
        let current = null;
        let next = null;

        for (let i = 0; i < progs.length; i++) {
            const p = progs[i];
            if (p.start <= now && p.stop > now) {
                current = p;
                next = progs[i + 1] || null;
                break;
            }
            if (p.start > now) {
                next = p;
                break;
            }
        }
        if (!current && !next) return null;
        const progress = current
            ? Math.min(100, Math.max(0, ((now - current.start) / Math.max(1, current.stop - current.start)) * 100))
            : 0;
        return { current, next, progress, list: progs };
    }
}

function summarizeCategories(items) {
    const map = new Map();
    for (const item of items) {
        const grp = item.group || 'Général';
        map.set(grp, (map.get(grp) || 0) + 1);
    }
    return Array.from(map, ([name, count]) => ({ name, count }));
}

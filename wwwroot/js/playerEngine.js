/**
 * MDSK TV - Ultra-Fluid Multi-Engine Video Player
 * Direct-first with instant proxy auto-fallback, off-thread HLS/MPEG-TS workers, and zero-stutter buffering.
 */

const BUFFER_PROFILES = {
    fast: {
        maxBufferLength: 14,
        maxMaxBufferLength: 30,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 6,
        mpegtsStashSize: 256
    },
    balanced: {
        maxBufferLength: 26,
        maxMaxBufferLength: 60,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 10,
        mpegtsStashSize: 512
    },
    antifreeze: {
        maxBufferLength: 55,
        maxMaxBufferLength: 120,
        liveSyncDurationCount: 5,
        liveMaxLatencyDurationCount: 16,
        mpegtsStashSize: 1024
    }
};

export class PlayerInstance {
    constructor(videoEl, options = {}) {
        this.video = videoEl;
        this.hls = null;
        this.mpegts = null;
        this.dash = null;
        this.currentItem = null;
        this.engineName = 'Idle';
        this.usingProxy = false;
        this.onStateChange = options.onStateChange || (() => {});
        this.onTracksUpdate = options.onTracksUpdate || (() => {});
        this.onStats = options.onStats || (() => {});
        this.onError = options.onError || (() => {});
        this._retryCount = 0;
        this._maxRetries = 3;
        this._retryTimer = null;
        this._statsTimer = null;
        this._telemetryEnabled = false;
        this._proxyMode = options.proxyMode || 'auto';
        this._bufferProfile = options.bufferProfile || 'balanced';
        this.hasBackendProxy = options.hasBackendProxy !== false;
        this._resolveStalker = options.resolveStalker || null;
        this._playToken = 0;
        this._activeStreamToken = 0;

        this._audioCtx = null;
        this._gainNode = null;
        this._sourceNode = null;

        this._bindVideoEvents();
    }

    setConfig({ proxyMode, bufferProfile, hasBackendProxy }) {
        if (proxyMode) this._proxyMode = proxyMode;
        if (bufferProfile) this._bufferProfile = bufferProfile;
        if (typeof hasBackendProxy === 'boolean') this.hasBackendProxy = hasBackendProxy;
    }

    setTelemetryEnabled(enabled) {
        this._telemetryEnabled = Boolean(enabled);
        if (this._telemetryEnabled && this.currentItem) {
            this._startTelemetryLoop();
        } else {
            clearInterval(this._statsTimer);
            this._statsTimer = null;
        }
    }

    _bindVideoEvents() {
        const markReady = () => {
            this._retryCount = 0;
            this.onStateChange('playing');
        };
        this.video.addEventListener('loadeddata', markReady);
        this.video.addEventListener('canplay', markReady);
        this.video.addEventListener('playing', markReady);
        this.video.addEventListener('pause', () => {
            if (!this.video.ended) this.onStateChange('paused');
        });
        this.video.addEventListener('ended', () => this.onStateChange('ended'));
        this.video.addEventListener('error', () => {
            const err = this.video.error;
            // Ignore spurious error events fired when destroyEngine() clears src/calls load()
            if (err && this.currentItem && this._activeStreamToken === this._playToken && (this.hls || this.mpegts || this.dash || this.video.getAttribute('src'))) {
                this._handlePlaybackFailure(`Erreur média (${err.code})`);
            }
        });
    }

    destroyEngine() {
        clearTimeout(this._retryTimer);
        clearInterval(this._statsTimer);
        this._retryTimer = null;
        this._statsTimer = null;

        if (this.hls) {
            try { this.hls.destroy(); } catch { /* ignore */ }
            this.hls = null;
        }
        if (this.mpegts) {
            try {
                this.mpegts.pause();
                this.mpegts.unload();
                this.mpegts.detachMediaElement();
                this.mpegts.destroy();
            } catch { /* ignore */ }
            this.mpegts = null;
        }
        if (this.dash) {
            try { this.dash.reset(); } catch { /* ignore */ }
            this.dash = null;
        }

        if (this.video.hasAttribute('src')) {
            this.video.removeAttribute('src');
            this.video.load();
        }
    }

    buildStreamUrl(rawUrl, item, forceProxy = false) {
        if (!rawUrl) return '';
        if (!this.hasBackendProxy) {
            this.usingProxy = false;
            return rawUrl;
        }
        const isPlainHttp = /^http:\/\//i.test(rawUrl);
        const isTypicalIptv = /\.ts(\?|$)|\/\d+(\?|$)|:\d{4,5}\//i.test(rawUrl);
        const needsCustomHeaders = Boolean(item?.userAgent || item?.referer || item?._forceProxy || isPlainHttp || isTypicalIptv);
        const shouldProxy = forceProxy ||
            this._proxyMode === 'always' ||
            (this._proxyMode === 'auto' && needsCustomHeaders);

        this.usingProxy = shouldProxy;
        if (!shouldProxy) return rawUrl;

        const params = new URLSearchParams({ url: rawUrl });
        if (item?.userAgent) params.set('ua', item.userAgent);
        if (item?.referer) params.set('ref', item.referer);
        return `/api/stream?${params.toString()}`;
    }

    detectStreamType(url, item) {
        const lower = (url || '').toLowerCase();
        if (lower.includes('.m3u8') || lower.includes('type=m3u8')) return 'hls';
        if (lower.includes('.mpd')) return 'dash';
        if (lower.includes('.mp4') || lower.includes('.mkv') || lower.includes('.webm') || lower.includes('.mov') || lower.includes('.m4v')) return 'native';
        if (lower.includes('.aac') || lower.includes('.mp3')) return 'native';
        if (lower.endsWith('.ts') || lower.includes('.ts?') || /\/\d+(\?.*)?$/.test(lower)) return 'mpegts';
        if (item?.kind === 'movie' || item?.kind === 'series') return 'native';
        return 'hls';
    }

    async play(item, options = {}) {
        const token = ++this._playToken;
        this.currentItem = item;
        this._retryCount = 0;
        this.destroyEngine();
        this.onStateChange('loading');

        let rawUrl = options.overrideUrl || item.url;
        if (item.stalker && !rawUrl && this._resolveStalker) {
            try {
                rawUrl = await this._resolveStalker(item);
                if (token !== this._playToken) return;
                item.resolvedUrl = rawUrl;
            } catch (err) {
                this.onError(err.message || 'Impossible de résoudre le flux Stalker.');
                this.onStateChange('error');
                return;
            }
        }

        if (!rawUrl) {
            this.onError('URL de flux manquante.');
            this.onStateChange('error');
            return;
        }

        const forceProxy = Boolean(options.forceProxy);
        const playUrl = this.buildStreamUrl(rawUrl, item, forceProxy);
        const streamType = options.forceType || this.detectStreamType(rawUrl, item);

        this._startStream(playUrl, rawUrl, streamType, options.startTime || 0, token);
    }

    _startStream(playUrl, rawUrl, streamType, startTime, token) {
        if (token !== this._playToken) return;
        this._activeStreamToken = token;
        const profile = BUFFER_PROFILES[this._bufferProfile] || BUFFER_PROFILES.balanced;

        // Only enable CORS mode on <video> when routing through same-origin proxy
        if (this.usingProxy) {
            this.video.setAttribute('crossorigin', 'anonymous');
        } else {
            this.video.removeAttribute('crossorigin');
        }

        if (streamType === 'hls' && window.Hls && window.Hls.isSupported()) {
            this.engineName = this.usingProxy ? 'HLS.js (Proxy)' : 'HLS.js (Direct)';
            const hls = new window.Hls({
                enableWorker: true,
                progressive: false,
                lowLatencyMode: false,
                startLevel: -1,
                startFragPrefetch: true,
                abrEwmaDefaultEstimate: 1800000,
                abrEwmaFastLive: 3,
                abrEwmaSlowLive: 9,
                abrBandWidthFactor: 0.85,
                abrBandWidthUpFactor: 0.7,
                maxBufferLength: profile.maxBufferLength,
                maxMaxBufferLength: profile.maxMaxBufferLength,
                maxBufferSize: 80 * 1000 * 1000,
                maxBufferHole: 0.8,
                nudgeOffset: 0.2,
                nudgeMaxRetry: 10,
                maxFragLookUpTolerance: 0.25,
                stretchShortVideoTrack: true,
                forceKeyFrameOnDiscontinuity: true,
                liveSyncDurationCount: profile.liveSyncDurationCount,
                liveMaxLatencyDurationCount: profile.liveMaxLatencyDurationCount,
                backBufferLength: 25,
                manifestLoadingTimeOut: 12000,
                manifestLoadingMaxRetry: 2,
                fragLoadingTimeOut: 15000,
                fragLoadingMaxRetry: 5
            });
            this.hls = hls;

            hls.loadSource(playUrl);
            hls.attachMedia(this.video);

            hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
                if (token !== this._playToken) return;
                if (startTime > 0 && isFinite(startTime)) {
                    this.video.currentTime = startTime;
                }
                this.video.play().catch(() => {});
                this._emitTracks();
            });

            hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, () => this._emitTracks());
            hls.on(window.Hls.Events.SUBTITLE_TRACKS_UPDATED, () => this._emitTracks());

            hls.on(window.Hls.Events.ERROR, (_, data) => {
                if (token !== this._playToken) return;

                // Instant CORS/Network fallback from Direct -> Proxy on first status-0 block (even if non-fatal)
                const isCorsOrZero = data.type === window.Hls.ErrorTypes.NETWORK_ERROR &&
                    (!data.response || data.response.code === 0);
                if (!this.usingProxy && this.hasBackendProxy && this._proxyMode !== 'direct' && (isCorsOrZero || data.fatal)) {
                    this.currentItem._forceProxy = true;
                    const proxiedUrl = this.buildStreamUrl(rawUrl, this.currentItem, true);
                    this.destroyEngine();
                    this._startStream(proxiedUrl, rawUrl, 'hls', this.video.currentTime || startTime, token);
                    return;
                }

                if (!data.fatal) return;

                if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
                    hls.recoverMediaError();
                    return;
                }

                if (this.currentItem?.fallbackTsUrl && rawUrl !== this.currentItem.fallbackTsUrl) {
                    const tsUrl = this.currentItem.fallbackTsUrl;
                    this.currentItem._forceProxy = true;
                    this.destroyEngine();
                    this._startStream(this.buildStreamUrl(tsUrl, this.currentItem, true), tsUrl, 'mpegts', 0, token);
                    return;
                }

                // If stream is actually raw MPEG-TS or direct MP4 misdetected as HLS, fall back to mpegts then native
                if (data.details === 'manifestParsingError' && !/\.m3u8/i.test(rawUrl)) {
                    this.destroyEngine();
                    this._startStream(this.buildStreamUrl(rawUrl, this.currentItem, this.usingProxy), rawUrl, 'mpegts', 0, token);
                    return;
                }

                this._handlePlaybackFailure(`HLS: ${data.details || 'Flux indisponible'}`);
            });
        } else if (streamType === 'mpegts' && window.mpegts && window.mpegts.getFeatureList().mseLivePlayback) {
            this.engineName = this.usingProxy ? 'MPEG-TS (Proxy)' : 'MPEG-TS (Direct)';
            const player = window.mpegts.createPlayer({
                type: 'mpegts',
                isLive: this.currentItem?.kind === 'live',
                url: playUrl
            }, {
                enableWorker: true,
                lazyLoad: false,
                enableStashBuffer: true,
                stashInitialSize: profile.mpegtsStashSize,
                liveBufferLatencyChasing: false,
                autoCleanupSourceBuffer: true,
                autoCleanupMaxBackwardDuration: 15,
                autoCleanupMinBackwardDuration: 8
            });
            this.mpegts = player;
            player.attachMediaElement(this.video);
            player.load();
            Promise.resolve(player.play()).catch(() => {});

            player.on(window.mpegts.Events.ERROR, (errType, errDetail) => {
                if (token !== this._playToken) return;
                if (!this.usingProxy && this.hasBackendProxy && this._proxyMode !== 'direct') {
                    this.currentItem._forceProxy = true;
                    const proxiedUrl = this.buildStreamUrl(rawUrl, this.currentItem, true);
                    this.destroyEngine();
                    this._startStream(proxiedUrl, rawUrl, 'mpegts', 0, token);
                    return;
                }
                if (!this.currentItem._triedHlsFallback) {
                    this.currentItem._triedHlsFallback = true;
                    this.destroyEngine();
                    this._startStream(this.buildStreamUrl(rawUrl, this.currentItem, this.usingProxy), rawUrl, 'hls', 0, token);
                    return;
                }
                this._handlePlaybackFailure(`MPEG-TS: ${errType} ${errDetail}`);
            });
        } else if (streamType === 'dash' && window.dashjs) {
            this.engineName = 'DASH.js';
            const dash = window.dashjs.MediaPlayer().create();
            this.dash = dash;
            dash.initialize(this.video, playUrl, true);
        } else {
            this.engineName = this.usingProxy ? 'HTML5 (Proxy)' : 'HTML5 (Direct)';
            this.video.src = playUrl;
            if (startTime > 0 && isFinite(startTime)) {
                this.video.addEventListener('loadedmetadata', () => {
                    if (isFinite(this.video.duration) && startTime < this.video.duration - 5) {
                        this.video.currentTime = startTime;
                    }
                }, { once: true });
            }
            this.video.play().catch(() => {});
        }

        if (this._telemetryEnabled) {
            this._startTelemetryLoop();
        }
    }

    _handlePlaybackFailure(reason) {
        if (!this.currentItem) return;

        // Fast fallback from Direct -> Proxy on first HTML5/network failure
        if (!this.usingProxy && this._proxyMode !== 'direct') {
            this.currentItem._forceProxy = true;
            const rawUrl = this.currentItem.resolvedUrl || this.currentItem.url;
            const proxiedUrl = this.buildStreamUrl(rawUrl, this.currentItem, true);
            const type = this.detectStreamType(rawUrl, this.currentItem);
            const token = this._playToken;
            this.destroyEngine();
            this._startStream(proxiedUrl, rawUrl, type, this.video.currentTime || 0, token);
            return;
        }

        if (this._retryCount < this._maxRetries) {
            this._retryCount++;
            this.onStateChange('buffering');
            const delay = this._retryCount * 1200;
            const item = this.currentItem;
            const token = this._playToken;
            clearTimeout(this._retryTimer);
            this._retryTimer = setTimeout(() => {
                if (token !== this._playToken) return;
                const rawUrl = item.resolvedUrl || item.url;
                const playUrl = this.buildStreamUrl(rawUrl, item, true);
                const type = this.detectStreamType(rawUrl, item);
                this.destroyEngine();
                this._startStream(playUrl, rawUrl, type, this.video.currentTime || 0, token);
            }, delay);
            return;
        }

        this.onStateChange('error');
        this.onError(reason);
    }

    _emitTracks() {
        if (!this.hls) {
            this.onTracksUpdate({ levels: [], audioTracks: [], subtitleTracks: [] });
            return;
        }
        const levels = (this.hls.levels || []).map((l, index) => ({
            index,
            label: l.height ? `${l.height}p` : `${Math.round((l.bitrate || 0) / 1000)} kbps`,
            bitrate: l.bitrate || 0
        }));
        const audioTracks = (this.hls.audioTracks || []).map((a, index) => ({
            index,
            label: a.name || a.lang || `Audio ${index + 1}`
        }));
        const subtitleTracks = (this.hls.subtitleTracks || []).map((s, index) => ({
            index,
            label: s.name || s.lang || `Sous-titre ${index + 1}`
        }));
        this.onTracksUpdate({
            levels,
            currentLevel: this.hls.currentLevel,
            audioTracks,
            currentAudio: this.hls.audioTrack,
            subtitleTracks,
            currentSubtitle: this.hls.subtitleTrack
        });
    }

    setQualityLevel(levelIndex) {
        if (this.hls) this.hls.currentLevel = Number(levelIndex);
    }

    setAudioTrack(trackIndex) {
        if (this.hls) this.hls.audioTrack = Number(trackIndex);
    }

    setSubtitleTrack(trackIndex) {
        if (this.hls) this.hls.subtitleTrack = Number(trackIndex);
    }

    setAudioGain(percent) {
        const gainVal = Math.max(0, Math.min(2.5, percent / 100));
        try {
            if (!this._audioCtx && gainVal > 1) {
                const Ctx = window.AudioContext || window.webkitAudioContext;
                if (!Ctx) return;
                this._audioCtx = new Ctx();
                this._sourceNode = this._audioCtx.createMediaElementSource(this.video);
                this._gainNode = this._audioCtx.createGain();
                this._sourceNode.connect(this._gainNode);
                this._gainNode.connect(this._audioCtx.destination);
            }
            if (this._gainNode) {
                if (this._audioCtx.state === 'suspended') this._audioCtx.resume();
                this._gainNode.gain.value = gainVal;
            }
        } catch {
            // Cross-origin direct streams cannot be routed via WebAudio
        }
    }

    _startTelemetryLoop() {
        clearInterval(this._statsTimer);
        this._statsTimer = setInterval(() => {
            if (!this.video || !this._telemetryEnabled) return;
            const v = this.video;
            let bufferedSec = 0;
            try {
                if (v.buffered.length > 0) {
                    bufferedSec = Math.max(0, v.buffered.end(v.buffered.length - 1) - v.currentTime);
                }
            } catch { /* ignore */ }

            let bitrateKbps = 0;
            if (this.hls && this.hls.currentLevel >= 0 && this.hls.levels[this.hls.currentLevel]) {
                bitrateKbps = Math.round((this.hls.levels[this.hls.currentLevel].bitrate || 0) / 1000);
            }

            const quality = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
            this.onStats({
                engine: this.engineName,
                width: v.videoWidth || 0,
                height: v.videoHeight || 0,
                buffered: bufferedSec.toFixed(1),
                bitrateKbps,
                droppedFrames: quality ? quality.droppedVideoFrames : 0,
                totalFrames: quality ? quality.totalVideoFrames : 0
            });
        }, 1000);
    }

    captureScreenshot() {
        if (!this.video || !this.video.videoWidth) return false;
        const canvas = document.createElement('canvas');
        canvas.width = this.video.videoWidth;
        canvas.height = this.video.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(this.video, 0, 0, canvas.width, canvas.height);
        const link = document.createElement('a');
        const safeName = (this.currentItem?.name || 'mdsk-tv').replace(/[^a-z0-9_-]/gi, '_');
        link.download = `${safeName}_${Date.now()}.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
        return true;
    }
}

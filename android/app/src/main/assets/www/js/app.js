import { storage } from './storage.js';
import { PlaylistManager } from './playlistManager.js';
import { PlayerInstance } from './playerEngine.js';
import { VirtualList, VirtualGrid } from './virtualList.js';
import { I18n, detectDefaultLang } from './i18n.js';

const ADULT_CAT_RE = /\b(adult|xxx|18\+|porn|erotic|sexy)\b/i;

class MdskTvApp {
    constructor() {
        this.pm = new PlaylistManager();
        this.prefs = storage.getPrefs();
        this.currentView = 'home';
        this.searchQuery = '';
        this.selectedLiveCategory = 'ALL';
        this.selectedMovieCategory = 'ALL';
        this.selectedSeriesCategory = 'ALL';
        this.activeChannel = null;
        this.aspectModes = ['contain', 'cover', 'fill'];
        this.aspectIdx = 0;
        this.audioBoosted = false;
        this.osdTimer = null;
        this._lastProgressSaveAt = 0;

        this.allLive = [];
        this.allMovies = [];
        this.allSeries = [];
        this.filteredLive = [];
        this.filteredMovies = [];
        this.filteredSeries = [];

        this.mvPlayers = [];
        this.mvLayout = 4;
        this.mvTargetCell = 0;

        this.init();
    }

    async init() {
        this.applyAccent(this.prefs.accentColor);
        this.i18n = new I18n(this.prefs.lang || detectDefaultLang());
        this.deferredInstallPrompt = null;
        this.hasBackendProxy = true;
        if (/tizen|web0s|webos|smart-tv|smarttv|googletv|android tv|bravia|aft/i.test(navigator.userAgent)) {
            document.body.classList.add('tv-mode');
        }
        this.wakeLock = null;
        this.cacheDom();
        this.i18n.applyDom();
        this.initVirtualLists();
        this.initMainPlayer();
        this.bindEvents();
        this.syncSettingsForm();
        this.applyMonetization();
        this.registerPwa();
        this.checkBackendHealth();

        const [playlists, savedEpg] = await Promise.all([
            storage.getAllPlaylists(),
            storage.getEpg()
        ]);

        this.pm.playlists = playlists;
        if (savedEpg) this.pm.epg = savedEpg;

        this.rebuildIndexes();
        this.renderMultiViewCells();
    }

    cacheDom() {
        this.dom = {
            shell: document.getElementById('app-shell'),
            sidebar: document.getElementById('sidebar'),
            navBtns: document.querySelectorAll('.nav-btn'),
            mbBtns: document.querySelectorAll('.mb-btn'),
            views: document.querySelectorAll('.view'),
            touchFeedback: document.getElementById('touch-feedback'),
            lanUrlBox: document.getElementById('lan-url-box'),
            globalSearch: document.getElementById('global-search'),
            playlistFilter: document.getElementById('active-playlist-filter'),
            proxyDot: document.querySelector('#proxy-status-pill .dot'),
            proxyLabel: document.querySelector('#proxy-status-pill .label'),

            badgeLive: document.getElementById('badge-live'),
            badgeMovies: document.getElementById('badge-movies'),
            badgeSeries: document.getElementById('badge-series'),
            badgeFav: document.getElementById('badge-fav'),
            badgePlaylists: document.getElementById('badge-playlists'),

            statPlaylists: document.getElementById('stat-playlists'),
            statLive: document.getElementById('stat-live'),
            statVod: document.getElementById('stat-vod'),
            statEpg: document.getElementById('stat-epg'),

            homeContinueSec: document.getElementById('home-continue-section'),
            homeContinueList: document.getElementById('home-continue-list'),
            homeFavSec: document.getElementById('home-fav-section'),
            homeFavList: document.getElementById('home-fav-list'),

            liveCatSearch: document.getElementById('live-cat-search'),
            liveCatList: document.getElementById('live-categories-list'),
            liveSelectedCatTitle: document.getElementById('live-selected-cat-title'),
            liveFilteredCount: document.getElementById('live-filtered-count'),
            liveVirtualContainer: document.getElementById('live-channels-virtual'),

            moviesCatsStrip: document.getElementById('movies-cats-strip'),
            moviesCount: document.getElementById('movies-count'),
            moviesVirtualGrid: document.getElementById('movies-virtual-grid'),

            seriesCatsStrip: document.getElementById('series-cats-strip'),
            seriesCount: document.getElementById('series-count'),
            seriesVirtualGrid: document.getElementById('series-virtual-grid'),

            epgVirtual: document.getElementById('epg-guide-virtual'),
            favTotalCount: document.getElementById('fav-total-count'),
            favVirtualGrid: document.getElementById('favorites-virtual-grid'),
            playlistsCards: document.getElementById('playlists-cards'),

            playerStage: document.getElementById('main-player-stage'),
            video: document.getElementById('main-video'),
            playerIdle: document.getElementById('player-idle'),
            playerLoader: document.getElementById('player-loader'),
            playerError: document.getElementById('player-error'),
            playerErrorMsg: document.getElementById('player-error-msg'),
            statsOverlay: document.getElementById('stats-overlay'),

            osdLogo: document.getElementById('osd-logo'),
            osdTitle: document.getElementById('osd-title'),
            osdSub: document.getElementById('osd-sub'),
            btnOsdFav: document.getElementById('btn-osd-fav'),
            btnPlayPause: document.getElementById('btn-play-pause'),
            btnMute: document.getElementById('btn-mute'),
            volumeSlider: document.getElementById('volume-slider'),
            osdLiveBadge: document.getElementById('osd-live-badge'),
            vodSeekRow: document.getElementById('vod-seek-row'),
            vodSeekBar: document.getElementById('vod-seek-bar'),
            timeCurrent: document.getElementById('time-current'),
            timeDuration: document.getElementById('time-duration'),
            selectQuality: document.getElementById('select-quality'),
            selectAudio: document.getElementById('select-audio'),
            selectSubtitle: document.getElementById('select-subtitle'),
            selectSpeed: document.getElementById('select-speed'),
            btnBoost: document.getElementById('btn-boost'),

            epgNowTitle: document.getElementById('epg-now-title'),
            epgNowDesc: document.getElementById('epg-now-desc'),
            epgNowTime: document.getElementById('epg-now-time'),
            epgNowBar: document.getElementById('epg-now-bar'),
            epgNextTitle: document.getElementById('epg-next-title'),

            miniDock: document.getElementById('mini-dock'),
            miniDockTitle: document.getElementById('mini-dock-title'),
            mvGrid: document.getElementById('multiview-grid'),
            mvPickerList: document.getElementById('mv-picker-list'),
            mvPickerSearch: document.getElementById('mv-picker-search'),
            toastStack: document.getElementById('toast-stack')
        };
    }

    initVirtualLists() {
        this.liveVirtual = new VirtualList(this.dom.liveVirtualContainer, {
            rowHeight: 62,
            renderRow: (ch) => this.buildChannelRow(ch)
        });

        this.moviesVirtual = new VirtualGrid(this.dom.moviesVirtualGrid, {
            minCardWidth: 175,
            cardHeight: 285,
            renderCard: (item) => this.buildPosterCard(item)
        });

        this.seriesVirtual = new VirtualGrid(this.dom.seriesVirtualGrid, {
            minCardWidth: 175,
            cardHeight: 285,
            renderCard: (item) => this.buildPosterCard(item)
        });

        this.favVirtual = new VirtualGrid(this.dom.favVirtualGrid, {
            minCardWidth: 175,
            cardHeight: 285,
            renderCard: (item) => this.buildPosterCard(item)
        });

        this.epgVirtual = new VirtualList(this.dom.epgVirtual, {
            rowHeight: 74,
            renderRow: (ch) => this.buildEpgGuideRow(ch)
        });
    }

    initMainPlayer() {
        this.player = new PlayerInstance(this.dom.video, {
            proxyMode: this.prefs.proxyMode,
            bufferProfile: this.prefs.bufferProfile,
            resolveStalker: (item) => this.pm.resolveStalkerUrl(item),
            onStateChange: (state) => this.handlePlayerState(state),
            onTracksUpdate: (tracks) => this.updateTrackSelectors(tracks),
            onStats: (stats) => this.renderStats(stats),
            onError: (msg) => {
                this.dom.playerLoader.classList.add('hidden');
                this.dom.playerError.classList.remove('hidden');
                this.dom.playerErrorMsg.textContent = msg;
            }
        });
    }

    async checkBackendHealth() {
        try {
            const res = await fetch('/api/health');
            if (res.ok) {
                const data = await res.json();
                this.hasBackendProxy = true;
                this.pm.hasBackendProxy = true;
                this.player.setConfig({ hasBackendProxy: true });
                this.dom.proxyDot.classList.add('online');
                this.dom.proxyLabel.textContent = this.i18n.t('proxy_active');
                if (this.dom.lanUrlBox) {
                    this.dom.lanUrlBox.textContent = data.lanUrl || window.location.origin;
                }
                return;
            }
        } catch { /* ignore */ }
        this.hasBackendProxy = false;
        this.pm.hasBackendProxy = false;
        this.player.setConfig({ hasBackendProxy: false });
        this.dom.proxyDot.classList.remove('online');
        this.dom.proxyLabel.textContent = this.i18n.t('proxy_static');
        if (this.dom.lanUrlBox) {
            this.dom.lanUrlBox.textContent = window.location.origin;
        }
    }

    registerPwa() {
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.register('/sw.js').catch(() => {});
        }
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            this.deferredInstallPrompt = e;
        });
        window.addEventListener('appinstalled', () => {
            this.deferredInstallPrompt = null;
            this.toast(this.i18n.t('toast_installed'));
        });
    }

    async triggerPwaInstall() {
        if (this.deferredInstallPrompt) {
            this.deferredInstallPrompt.prompt();
            await this.deferredInstallPrompt.userChoice;
            this.deferredInstallPrompt = null;
            return;
        }
        const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
        this.toast(this.i18n.t(isIos ? 'toast_install_ios' : 'toast_install_manual'));
    }

    setLanguage(code) {
        this.prefs.lang = code;
        storage.savePrefs(this.prefs);
        this.i18n.setLang(code);
        this.i18n.applyDom();
        const topSel = document.getElementById('topbar-lang-select');
        const setSel = document.getElementById('set-language');
        if (topSel) topSel.value = this.i18n.lang;
        if (setSel) setSel.value = this.i18n.lang;
        this.dom.proxyLabel.textContent = this.i18n.t(this.hasBackendProxy ? 'proxy_active' : 'proxy_static');
        this.rebuildIndexes();
    }

    bindEvents() {
        document.getElementById('btn-toggle-sidebar').addEventListener('click', () => {
            this.dom.sidebar.classList.toggle('collapsed');
        });

        document.getElementById('btn-mobile-drawer')?.addEventListener('click', () => {
            this.dom.sidebar.classList.toggle('drawer-open');
        });

        document.getElementById('btn-toggle-tv-mode')?.addEventListener('click', () => {
            const on = document.body.classList.toggle('tv-mode');
            this.toast(this.i18n.t(on ? 'toast_tv_on' : 'toast_tv_off'));
        });

        document.getElementById('topbar-lang-select')?.addEventListener('change', (e) => {
            this.setLanguage(e.target.value);
        });
        document.getElementById('set-language')?.addEventListener('change', (e) => {
            this.setLanguage(e.target.value);
        });
        document.getElementById('btn-install-pwa')?.addEventListener('click', () => this.triggerPwaInstall());
        document.getElementById('btn-install-pwa-settings')?.addEventListener('click', () => this.triggerPwaInstall());

        this.dom.navBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                this.dom.sidebar.classList.remove('drawer-open');
                this.switchView(btn.dataset.view);
            });
        });

        this.dom.mbBtns.forEach((btn) => {
            btn.addEventListener('click', () => this.switchView(btn.dataset.view));
        });

        document.querySelectorAll('[data-jump]').forEach((el) => {
            el.addEventListener('click', () => this.switchView(el.dataset.jump));
        });

        // Search debounce
        let searchTimer;
        this.dom.globalSearch.addEventListener('input', (e) => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                this.searchQuery = e.target.value.trim().toLowerCase();
                this.applyFilters();
            }, 90);
        });

        this.dom.playlistFilter.addEventListener('change', (e) => {
            this.prefs.activePlaylistId = e.target.value;
            storage.savePrefs(this.prefs);
            this.rebuildIndexes();
        });

        this.dom.liveCatSearch.addEventListener('input', () => this.renderLiveCategories());

        // Modals open/close
        ['btn-open-add-modal', 'btn-hero-add', 'btn-playlists-add'].forEach((id) => {
            document.getElementById(id)?.addEventListener('click', () => this.openAddModal('universal'));
        });
        document.getElementById('btn-add-epg-modal')?.addEventListener('click', () => this.openAddModal('epg'));

        document.querySelectorAll('[data-close-modal]').forEach((btn) => {
            btn.addEventListener('click', () => {
                document.getElementById(btn.dataset.closeModal).classList.add('hidden');
            });
        });

        document.querySelectorAll('.modal-backdrop').forEach((bd) => {
            bd.addEventListener('click', (e) => {
                if (e.target === bd) bd.classList.add('hidden');
            });
        });

        // Add Modal Tabs
        document.querySelectorAll('#add-modal-tabs .tab-btn').forEach((tab) => {
            tab.addEventListener('click', () => this.switchAddModalTab(tab.dataset.tab));
        });

        this.bindPlaylistForms();
        this.bindPlayerControls();
        this.bindSettingsAndBackup();
        this.bindKeyboardShortcuts();

        document.getElementById('btn-load-demo').addEventListener('click', () => this.loadDemoPlaylist());
        document.getElementById('btn-clear-history').addEventListener('click', () => {
            this.prefs.history = [];
            storage.savePrefs(this.prefs);
            this.renderHomeSections();
        });
        document.getElementById('btn-refresh-epg').addEventListener('click', () => this.refreshAllEpg());

        // Multi-view controls
        document.querySelectorAll('[data-mv-layout]').forEach((btn) => {
            btn.addEventListener('click', () => {
                this.mvLayout = Number(btn.dataset.mvLayout);
                this.renderMultiViewCells();
            });
        });
        document.getElementById('btn-mv-stop-all').addEventListener('click', () => {
            this.mvPlayers.forEach((p) => p?.destroyEngine());
            this.renderMultiViewCells();
        });
        this.dom.mvPickerSearch.addEventListener('input', () => this.renderMvPickerList());
    }

    bindPlaylistForms() {
        const dropZone = document.getElementById('uni-drop-zone');
        const fileInput = document.getElementById('uni-file');
        const rawArea = document.getElementById('uni-raw');
        const fileNameEl = document.getElementById('uni-file-name');

        const handleFile = async (file) => {
            if (!file) return;
            fileNameEl.textContent = `Fichier chargé : ${file.name} (${(file.size / 1024).toFixed(1)} Ko)`;
            if (!document.getElementById('uni-name').value) {
                document.getElementById('uni-name').value = file.name.replace(/\.[^.]+$/, '');
            }
            rawArea.value = await file.text();
        };

        fileInput.addEventListener('change', (e) => handleFile(e.target.files[0]));
        dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
        dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
        dropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropZone.classList.remove('dragover');
            handleFile(e.dataTransfer.files[0]);
        });

        // Universal M3U / PLS / XSPF / JSON / TXT submit
        document.getElementById('tab-universal').addEventListener('submit', async (e) => {
            e.preventDefault();
            const name = document.getElementById('uni-name').value.trim();
            const url = document.getElementById('uni-url').value.trim();
            const rawText = rawArea.value.trim();
            const format = document.getElementById('uni-format').value;
            const userAgent = document.getElementById('uni-ua').value.trim();
            const referer = document.getElementById('uni-ref').value.trim();

            if (!url && !rawText) {
                return this.toast('Veuillez fournir une URL, un fichier ou du texte.', true);
            }

            // Auto-detect Xtream get.php URL
            if (url && format === 'auto') {
                const xt = PlaylistManager.tryParseXtreamFromUrl(url);
                if (xt) {
                    try {
                        this.toast('URL Xtream détectée — connexion API Xtream en cours...');
                        const pl = await this.pm.addXtreamPlaylist({ name: name || `Xtream (${xt.username})`, ...xt, userAgent });
                        await this.commitNewPlaylist(pl);
                        document.getElementById('modal-add-playlist').classList.add('hidden');
                        return;
                    } catch {
                        // Fallback to standard M3U download if player_api.php is disabled
                    }
                }
            }

            try {
                this.toast('Import et analyse de la playlist en cours...');
                const pl = await this.pm.addUrlOrTextPlaylist({ name, url, rawText, format, userAgent, referer });
                await this.commitNewPlaylist(pl);
                document.getElementById('modal-add-playlist').classList.add('hidden');
            } catch (err) {
                this.toast(err.message, true);
            }
        });

        // Xtream submit
        document.getElementById('tab-xtream').addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                this.toast('Connexion au serveur Xtream Codes...');
                const pl = await this.pm.addXtreamPlaylist({
                    name: document.getElementById('xt-name').value.trim(),
                    serverUrl: document.getElementById('xt-server').value.trim(),
                    username: document.getElementById('xt-user').value.trim(),
                    password: document.getElementById('xt-pass').value,
                    userAgent: document.getElementById('xt-ua').value.trim()
                });
                await this.commitNewPlaylist(pl);
                document.getElementById('modal-add-playlist').classList.add('hidden');
            } catch (err) {
                this.toast(err.message, true);
            }
        });

        // Stalker submit
        document.getElementById('tab-stalker').addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                this.toast('Handshake avec le portail Stalker/MAG...');
                const pl = await this.pm.addStalkerPlaylist({
                    name: document.getElementById('stk-name').value.trim(),
                    portalUrl: document.getElementById('stk-url').value.trim(),
                    macAddress: document.getElementById('stk-mac').value.trim()
                });
                await this.commitNewPlaylist(pl);
                document.getElementById('modal-add-playlist').classList.add('hidden');
            } catch (err) {
                this.toast(err.message, true);
            }
        });

        // Direct Stream submit
        document.getElementById('tab-direct').addEventListener('submit', async (e) => {
            e.preventDefault();
            const name = document.getElementById('dir-name').value.trim() || 'Flux Direct';
            const url = document.getElementById('dir-url').value.trim();
            if (!url) return;

            const item = {
                id: `direct_${Date.now()}`,
                playlistId: 'direct',
                kind: 'live',
                name,
                url,
                group: 'Flux Directs',
                logo: ''
            };
            document.getElementById('modal-add-playlist').classList.add('hidden');
            this.switchView('live');
            this.playItem(item);
        });

        // EPG submit
        const epgFileInput = document.getElementById('epg-file-input');
        epgFileInput.addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            try {
                this.toast('Analyse du fichier XMLTV...');
                const epg = await this.pm.loadXmltvFromText(await file.text());
                await storage.saveEpg(epg);
                this.rebuildIndexes();
                document.getElementById('modal-add-playlist').classList.add('hidden');
                this.toast(`EPG chargé (${epg.count} programmes).`);
            } catch (err) {
                this.toast(err.message, true);
            }
        });

        document.getElementById('tab-epg').addEventListener('submit', async (e) => {
            e.preventDefault();
            const url = document.getElementById('epg-url-input').value.trim();
            if (!url) return;
            try {
                this.toast('Téléchargement du guide XMLTV...');
                const epg = await this.pm.loadXmltvFromUrl(url);
                await storage.saveEpg(epg);
                this.rebuildIndexes();
                document.getElementById('modal-add-playlist').classList.add('hidden');
                this.toast(`EPG chargé (${epg.count} programmes).`);
            } catch (err) {
                this.toast(err.message, true);
            }
        });
    }

    bindPlayerControls() {
        const v = this.dom.video;

        this.dom.playerStage.addEventListener('mousemove', () => {
            this.dom.playerStage.classList.add('osd-visible');
            clearTimeout(this.osdTimer);
            this.osdTimer = setTimeout(() => this.dom.playerStage.classList.remove('osd-visible'), 2500);
        });

        this.dom.playerStage.addEventListener('dblclick', (e) => {
            if (e.target.closest('.player-osd')) return;
            this.toggleFullscreen();
        });

        this.bindTouchGestures();

        this.dom.btnPlayPause.addEventListener('click', () => this.togglePlayPause());
        document.getElementById('btn-prev-ch').addEventListener('click', () => this.zapChannel(-1));
        document.getElementById('btn-next-ch').addEventListener('click', () => this.zapChannel(1));
        this.dom.btnMute.addEventListener('click', () => this.toggleMute());

        this.dom.volumeSlider.addEventListener('input', (e) => {
            v.volume = Number(e.target.value) / 100;
            v.muted = v.volume === 0;
            this.updateMuteIcon();
        });

        this.dom.vodSeekBar.addEventListener('input', (e) => {
            if (isFinite(v.duration)) {
                v.currentTime = (Number(e.target.value) / 100) * v.duration;
            }
        });

        v.addEventListener('timeupdate', () => {
            if (!this.activeChannel || !isFinite(v.duration) || v.duration <= 0) return;
            const sec = Math.floor(v.currentTime);
            if (sec !== this._lastSec) {
                this._lastSec = sec;
                this.dom.vodSeekBar.value = String((v.currentTime / v.duration) * 100);
                this.dom.timeCurrent.textContent = formatTime(v.currentTime);
                this.dom.timeDuration.textContent = formatTime(v.duration);
            }

            // Save VOD resume position at most once every 12s without rebuilding DOM
            if (this.activeChannel.kind !== 'live') {
                const now = Date.now();
                if (now - this._lastProgressSaveAt > 12000) {
                    this._lastProgressSaveAt = now;
                    this.saveHistoryProgress(this.activeChannel, v.currentTime, v.duration, false);
                }
            }
        });

        this.dom.selectQuality.addEventListener('change', (e) => this.player.setQualityLevel(e.target.value));
        this.dom.selectAudio.addEventListener('change', (e) => this.player.setAudioTrack(e.target.value));
        this.dom.selectSubtitle.addEventListener('change', (e) => this.player.setSubtitleTrack(e.target.value));
        this.dom.selectSpeed.addEventListener('change', (e) => { v.playbackRate = Number(e.target.value); });

        document.getElementById('btn-aspect').addEventListener('click', () => {
            this.aspectIdx = (this.aspectIdx + 1) % this.aspectModes.length;
            v.style.objectFit = this.aspectModes[this.aspectIdx];
            this.toast(`Format vidéo : ${this.aspectModes[this.aspectIdx].toUpperCase()}`);
        });

        this.dom.btnBoost.addEventListener('click', () => {
            this.audioBoosted = !this.audioBoosted;
            this.player.setAudioGain(this.audioBoosted ? 165 : 100);
            this.dom.btnBoost.classList.toggle('active', this.audioBoosted);
            this.toast(this.audioBoosted ? 'Boost Audio activé (165%)' : 'Audio normal (100%)');
        });

        document.getElementById('btn-fullscreen').addEventListener('click', () => this.toggleFullscreen());
        document.getElementById('btn-osd-pip').addEventListener('click', () => this.togglePiP());
        document.getElementById('btn-osd-stats').addEventListener('click', () => {
            const hidden = this.dom.statsOverlay.classList.toggle('hidden');
            this.player.setTelemetryEnabled(!hidden);
        });
        document.getElementById('btn-osd-snap').addEventListener('click', () => {
            if (!this.player.captureScreenshot()) this.toast('Aucune image vidéo disponible.', true);
        });
        this.dom.btnOsdFav.addEventListener('click', () => {
            if (this.activeChannel) this.toggleFavorite(this.activeChannel);
        });

        document.getElementById('btn-retry-stream').addEventListener('click', () => {
            if (this.activeChannel) this.playItem(this.activeChannel);
        });
        document.getElementById('btn-toggle-proxy-retry').addEventListener('click', () => {
            if (this.activeChannel) this.playItem(this.activeChannel, { forceProxy: true });
        });

        document.getElementById('btn-mini-expand').addEventListener('click', () => this.switchView('live'));
        document.getElementById('btn-mini-stop').addEventListener('click', () => {
            this.player.destroyEngine();
            this.activeChannel = null;
            this.dom.miniDock.classList.add('hidden');
            this.dom.playerIdle.classList.remove('hidden');
        });
    }

    bindSettingsAndBackup() {
        document.querySelectorAll('#accent-swatches .swatch').forEach((sw) => {
            sw.addEventListener('click', () => {
                this.prefs.accentColor = sw.dataset.color;
                this.applyAccent(this.prefs.accentColor);
                document.querySelectorAll('#accent-swatches .swatch').forEach((s) => s.classList.toggle('active', s === sw));
            });
        });

        document.getElementById('btn-save-settings').addEventListener('click', () => {
            this.prefs.proxyMode = document.getElementById('set-proxy-mode').value;
            this.prefs.bufferProfile = document.getElementById('set-buffer-profile').value;
            this.prefs.userAgent = document.getElementById('set-user-agent').value.trim() || 'VLC/3.0.20 LibVLC/3.0.20';
            this.prefs.parentalPin = document.getElementById('set-parental-pin').value.trim();
            storage.savePrefs(this.prefs);
            this.player.setConfig({ proxyMode: this.prefs.proxyMode, bufferProfile: this.prefs.bufferProfile });
            this.rebuildIndexes();
            this.toast('Paramètres enregistrés !');
        });

        document.getElementById('btn-save-monetization')?.addEventListener('click', () => {
            this.prefs.monetization = {
                adsensePubId: document.getElementById('set-adsense-pub').value.trim(),
                adsenseSlotId: document.getElementById('set-adsense-slot').value.trim(),
                vastTagUrl: document.getElementById('set-vast-tag').value.trim(),
                checkoutUrl: document.getElementById('set-checkout-url').value.trim()
            };
            storage.savePrefs(this.prefs);
            this.applyMonetization();
            this.toast('Configuration de monétisation enregistrée !');
        });

        document.getElementById('btn-export-backup').addEventListener('click', () => {
            const payload = {
                app: 'MDSK TV',
                exportedAt: new Date().toISOString(),
                prefs: this.prefs,
                playlists: this.pm.playlists
            };
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `mdsk-tv-backup-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
        });

        document.getElementById('input-import-backup').addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            try {
                const data = JSON.parse(await file.text());
                if (data.prefs) {
                    this.prefs = { ...this.prefs, ...data.prefs };
                    storage.savePrefs(this.prefs);
                }
                if (Array.isArray(data.playlists)) {
                    for (const pl of data.playlists) {
                        await storage.savePlaylist(pl);
                    }
                    this.pm.playlists = await storage.getAllPlaylists();
                }
                this.rebuildIndexes();
                this.toast('Sauvegarde restaurée avec succès !');
            } catch {
                this.toast('Fichier de sauvegarde invalide.', true);
            }
        });
    }

    bindTouchGestures() {
        let touchStartX = 0;
        let touchStartY = 0;
        let lastTapTime = 0;
        const stage = this.dom.playerStage;

        stage.addEventListener('touchstart', (e) => {
            if (e.target.closest('.player-osd')) return;
            const t = e.touches[0];
            touchStartX = t.clientX;
            touchStartY = t.clientY;
        }, { passive: true });

        stage.addEventListener('touchend', (e) => {
            if (e.target.closest('.player-osd')) return;
            const t = e.changedTouches[0];
            const dx = t.clientX - touchStartX;
            const dy = t.clientY - touchStartY;

            // Horizontal swipe on Live TV = zap channels
            if (Math.abs(dx) > 65 && Math.abs(dy) < 50 && this.activeChannel?.kind === 'live') {
                const delta = dx > 0 ? -1 : 1;
                this.zapChannel(delta);
                this.showTouchFeedback(delta > 0 ? 'Chaîne suivante' : 'Chaîne précédente');
                return;
            }

            // Double tap left/right on VOD = seek -10s / +10s
            const now = Date.now();
            if (now - lastTapTime < 280 && this.activeChannel && this.activeChannel.kind !== 'live') {
                const rect = stage.getBoundingClientRect();
                const isRight = t.clientX - rect.left > rect.width / 2;
                const offset = isRight ? 10 : -10;
                const v = this.dom.video;
                if (isFinite(v.duration)) {
                    v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + offset));
                    this.showTouchFeedback(isRight ? '+10s' : '-10s');
                }
                lastTapTime = 0;
                return;
            }
            lastTapTime = now;

            // Single tap toggles OSD smoothly on phones/tablets
            stage.classList.toggle('osd-visible');
            clearTimeout(this.osdTimer);
            if (stage.classList.contains('osd-visible')) {
                this.osdTimer = setTimeout(() => stage.classList.remove('osd-visible'), 3000);
            }
        }, { passive: true });
    }

    showTouchFeedback(text) {
        const el = this.dom.touchFeedback;
        if (!el) return;
        el.textContent = text;
        el.classList.remove('hidden');
        clearTimeout(this._tfTimer);
        this._tfTimer = setTimeout(() => el.classList.add('hidden'), 800);
    }

    bindKeyboardShortcuts() {
        window.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                this.dom.globalSearch.focus();
                return;
            }
            if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;

            const isTv = document.body.classList.contains('tv-mode');

            if (e.key === 'ChannelUp' || e.key === 'PageUp') {
                e.preventDefault();
                this.zapChannel(-1);
            } else if (e.key === 'ChannelDown' || e.key === 'PageDown') {
                e.preventDefault();
                this.zapChannel(1);
            } else if (e.key === 'MediaPlayPause') {
                if (this.activeChannel) {
                    e.preventDefault();
                    this.togglePlayPause();
                }
            } else if (isTv && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                e.preventDefault();
                this.moveTvFocus(e.key);
            } else if (e.key === 'Enter' && document.activeElement && document.activeElement !== document.body) {
                if (document.activeElement.classList.contains('ch-row') || document.activeElement.classList.contains('poster-card')) {
                    e.preventDefault();
                    document.activeElement.click();
                }
            } else if (e.key === 'Escape' || e.key === 'Backspace') {
                if (document.fullscreenElement) {
                    document.exitFullscreen?.().catch(() => {});
                } else if (isTv && this.currentView !== 'home') {
                    this.switchView('home');
                }
            } else if (e.key === 'ArrowUp' && this.currentView === 'live') {
                e.preventDefault();
                this.zapChannel(-1);
            } else if (e.key === 'ArrowDown' && this.currentView === 'live') {
                e.preventDefault();
                this.zapChannel(1);
            } else if (e.key === ' ') {
                if (this.activeChannel) {
                    e.preventDefault();
                    this.togglePlayPause();
                }
            } else if (e.key.toLowerCase() === 'f') {
                this.toggleFullscreen();
            } else if (e.key.toLowerCase() === 'm') {
                this.toggleMute();
            } else if (e.key.toLowerCase() === 'p') {
                this.togglePiP();
            } else if (e.key.toLowerCase() === 's') {
                const hidden = this.dom.statsOverlay.classList.toggle('hidden');
                this.player.setTelemetryEnabled(!hidden);
            }
        });
    }

    moveTvFocus(dir) {
        const focusables = Array.from(document.querySelectorAll('.nav-btn, .btn, .cat-row, .ch-row, .poster-card, .osd-btn')).filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        });
        if (focusables.length === 0) return;
        const cur = document.activeElement;
        if (!cur || !focusables.includes(cur)) {
            focusables[0].focus();
            return;
        }
        const cr = cur.getBoundingClientRect();
        const cx = cr.left + cr.width / 2;
        const cy = cr.top + cr.height / 2;

        let best = null;
        let bestScore = Infinity;
        for (const el of focusables) {
            if (el === cur) continue;
            const r = el.getBoundingClientRect();
            const ex = r.left + r.width / 2;
            const ey = r.top + r.height / 2;
            const dx = ex - cx;
            const dy = ey - cy;
            const match = (dir === 'ArrowRight' && dx > 10) ||
                          (dir === 'ArrowLeft' && dx < -10) ||
                          (dir === 'ArrowDown' && dy > 10) ||
                          (dir === 'ArrowUp' && dy < -10);
            if (!match) continue;
            const dist = (dir === 'ArrowLeft' || dir === 'ArrowRight')
                ? Math.abs(dx) + Math.abs(dy) * 2.5
                : Math.abs(dy) + Math.abs(dx) * 2.5;
            if (dist < bestScore) {
                bestScore = dist;
                best = el;
            }
        }
        best?.focus();
    }

    syncSettingsForm() {
        document.getElementById('set-proxy-mode').value = this.prefs.proxyMode;
        document.getElementById('set-buffer-profile').value = this.prefs.bufferProfile;
        document.getElementById('set-user-agent').value = this.prefs.userAgent;
        document.getElementById('set-parental-pin').value = this.prefs.parentalPin;
        const m = this.prefs.monetization || {};
        const pubEl = document.getElementById('set-adsense-pub');
        if (pubEl) pubEl.value = m.adsensePubId || '';
        const slotEl = document.getElementById('set-adsense-slot');
        if (slotEl) slotEl.value = m.adsenseSlotId || '';
        const vastEl = document.getElementById('set-vast-tag');
        if (vastEl) vastEl.value = m.vastTagUrl || '';
        const chkEl = document.getElementById('set-checkout-url');
        if (chkEl) chkEl.value = m.checkoutUrl || '';
        const topSel = document.getElementById('topbar-lang-select');
        const setSel = document.getElementById('set-language');
        if (topSel) topSel.value = this.i18n.lang;
        if (setSel) setSel.value = this.i18n.lang;
        document.querySelectorAll('#accent-swatches .swatch').forEach((s) => {
            s.classList.toggle('active', s.dataset.color.toLowerCase() === this.prefs.accentColor.toLowerCase());
        });
    }

    applyAccent(hex) {
        const clean = hex.replace('#', '');
        const num = parseInt(clean, 16);
        const r = (num >> 16) & 255;
        const g = (num >> 8) & 255;
        const b = num & 255;
        document.documentElement.style.setProperty('--accent', hex);
        document.documentElement.style.setProperty('--accent-rgb', `${r}, ${g}, ${b}`);
    }

    applyMonetization() {
        const m = this.prefs.monetization || {};

        // 1. Real Checkout / Subscription Link (Stripe / LemonSqueezy / PayPal)
        const proBtn = document.getElementById('btn-pro-checkout');
        if (proBtn) {
            if (m.checkoutUrl && /^https?:\/\//i.test(m.checkoutUrl)) {
                proBtn.href = m.checkoutUrl;
                proBtn.classList.remove('hidden');
            } else {
                proBtn.classList.add('hidden');
                proBtn.removeAttribute('href');
            }
        }

        // 2. Real Google AdSense Banner Slot (only loaded when valid ca-pub- ID is provided)
        const adSlot = document.getElementById('adsense-home-slot');
        if (adSlot) {
            if (m.adsensePubId && /^ca-pub-\d+$/i.test(m.adsensePubId) && m.adsenseSlotId) {
                if (!document.getElementById('mdsk-adsense-script')) {
                    const s = document.createElement('script');
                    s.id = 'mdsk-adsense-script';
                    s.async = true;
                    s.crossOrigin = 'anonymous';
                    s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(m.adsensePubId)}`;
                    document.head.appendChild(s);
                }
                adSlot.classList.remove('hidden');
                adSlot.innerHTML = `<ins class="adsbygoogle" style="display:block" data-ad-client="${escapeAttr(m.adsensePubId)}" data-ad-slot="${escapeAttr(m.adsenseSlotId)}" data-ad-format="auto" data-full-width-responsive="true"></ins>`;
                try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch { /* ignore */ }
            } else {
                adSlot.classList.add('hidden');
                adSlot.innerHTML = '';
            }
        }
    }

    async commitNewPlaylist(pl) {
        await storage.savePlaylist(pl);
        this.pm.playlists = await storage.getAllPlaylists();
        this.rebuildIndexes();
        this.toast(`"${pl.name}" importée (${pl.totalCount} éléments) !`);

        if (pl.epgUrl && (!this.pm.epg || !this.pm.epg.count)) {
            this.pm.loadXmltvFromUrl(pl.epgUrl).then(async (epg) => {
                await storage.saveEpg(epg);
                this.rebuildIndexes();
            }).catch(() => {});
        }

        if (pl.live.length > 0) this.switchView('live');
        else if (pl.movies.length > 0) this.switchView('movies');
        else if (pl.series.length > 0) this.switchView('series');
    }

    async loadDemoPlaylist() {
        const demoM3u = `#EXTM3U
#EXTINF:-1 tvg-logo="https://www.dw.com/favicon.ico" group-title="Info & Monde (Live)",DW English (TV Direct HLS)
https://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/index.m3u8
#EXTINF:-1 tvg-logo="https://www.dw.com/favicon.ico" group-title="Info & Monde (Live)",DW Español (TV Direct HLS)
https://dwamdstream103.akamaized.net/hls/live/2015526/dwstream103/index.m3u8
#EXTINF:-1 tvg-logo="https://www.dw.com/favicon.ico" group-title="Info & Monde (Live)",DW Arabic (TV Direct HLS)
https://dwamdstream104.akamaized.net/hls/live/2015530/dwstream104/index.m3u8
#EXTINF:-1 tvg-logo="https://media.w3.org/2010/05/bunny/poster.png" group-title="Demo & Tests HD",Big Buck Bunny 1080p (HLS)
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
#EXTINF:-1 tvg-logo="https://media.w3.org/2010/05/bunny/poster.png" group-title="VOD Cinéma Démo",Big Buck Bunny (Film VOD MP4)
https://media.w3.org/2010/05/bunny/trailer.mp4
#EXTINF:-1 tvg-logo="https://media.w3.org/2010/05/sintel/poster.png" group-title="VOD Cinéma Démo",Sintel (Film VOD MP4)
https://media.w3.org/2010/05/sintel/trailer.mp4`;

        try {
            const pl = await this.pm.addUrlOrTextPlaylist({
                name: 'MDSK Démo Gratuite',
                rawText: demoM3u,
                format: 'm3u'
            });
            const existing = this.pm.playlists.find((p) => p.name === 'MDSK Démo Gratuite');
            if (existing) pl.id = existing.id;
            await this.commitNewPlaylist(pl);
        } catch (err) {
            this.toast(err.message, true);
        }
    }

    rebuildIndexes() {
        const filterId = this.prefs.activePlaylistId;
        const activePlaylists = this.pm.playlists.filter((p) => p.enabled !== false && (filterId === 'all' || p.id === filterId));
        const hideAdult = Boolean(this.prefs.parentalPin) && !this.prefs.unlockedAdult;

        const filterAllowed = (arr) => hideAdult ? arr.filter((i) => !ADULT_CAT_RE.test(i.group || '')) : arr;

        this.allLive = filterAllowed(activePlaylists.flatMap((p) => p.live || []));
        this.allMovies = filterAllowed(activePlaylists.flatMap((p) => p.movies || []));
        this.allSeries = filterAllowed(activePlaylists.flatMap((p) => p.series || []));

        // Update filter dropdown
        const prev = this.prefs.activePlaylistId;
        this.dom.playlistFilter.innerHTML = `<option value="all">${escapeHtml(this.i18n.t('all_playlists'))} (${this.pm.playlists.length})</option>` +
            this.pm.playlists.map((p) => `<option value="${p.id}">${escapeHtml(p.name)} (${p.totalCount})</option>`).join('');
        this.dom.playlistFilter.value = this.pm.playlists.some((p) => p.id === prev) ? prev : 'all';

        // Update badges & stats
        this.dom.badgeLive.textContent = formatCount(this.allLive.length);
        this.dom.badgeMovies.textContent = formatCount(this.allMovies.length);
        this.dom.badgeSeries.textContent = formatCount(this.allSeries.length);
        this.dom.badgeFav.textContent = formatCount(this.prefs.favorites.length);
        this.dom.badgePlaylists.textContent = String(this.pm.playlists.length);

        this.dom.statPlaylists.textContent = String(this.pm.playlists.length);
        this.dom.statLive.textContent = formatCount(this.allLive.length);
        this.dom.statVod.textContent = formatCount(this.allMovies.length + this.allSeries.length);
        this.dom.statEpg.textContent = formatCount(this.pm.epg?.count || 0);

        this.renderLiveCategories();
        this.renderVodCategories(this.allMovies, this.dom.moviesCatsStrip, 'movie');
        this.renderVodCategories(this.allSeries, this.dom.seriesCatsStrip, 'series');
        this.renderPlaylistsManager();
        this.renderHomeSections();
        this.applyFilters();
    }

    renderLiveCategories() {
        const q = this.dom.liveCatSearch.value.trim().toLowerCase();
        const counts = new Map();
        for (const ch of this.allLive) {
            const g = ch.group || 'Général';
            counts.set(g, (counts.get(g) || 0) + 1);
        }

        const frag = document.createDocumentFragment();
        const makeBtn = (key, label, count) => {
            const b = document.createElement('button');
            b.className = `cat-row ${this.selectedLiveCategory === key ? 'active' : ''}`;
            b.innerHTML = `<span>${escapeHtml(label)}</span><b>${count}</b>`;
            b.addEventListener('click', () => {
                this.selectedLiveCategory = key;
                this.dom.liveSelectedCatTitle.textContent = label;
                this.renderLiveCategories();
                this.applyFilters();
            });
            return b;
        };

        if (!q) frag.appendChild(makeBtn('ALL', this.i18n.t('all_channels'), this.allLive.length));
        for (const [grp, cnt] of counts.entries()) {
            if (q && !grp.toLowerCase().includes(q)) continue;
            frag.appendChild(makeBtn(grp, grp, cnt));
        }
        this.dom.liveCatList.replaceChildren(frag);
    }

    renderVodCategories(items, container, kind) {
        const counts = new Map();
        for (const item of items) {
            const g = item.group || 'Général';
            counts.set(g, (counts.get(g) || 0) + 1);
        }

        const current = kind === 'movie' ? this.selectedMovieCategory : this.selectedSeriesCategory;
        const frag = document.createDocumentFragment();

        const addChip = (key, label) => {
            const btn = document.createElement('button');
            btn.className = `chip-btn ${current === key ? 'active' : ''}`;
            btn.textContent = label;
            btn.addEventListener('click', () => {
                if (kind === 'movie') this.selectedMovieCategory = key;
                else this.selectedSeriesCategory = key;
                this.renderVodCategories(items, container, kind);
                this.applyFilters();
            });
            frag.appendChild(btn);
        };

        addChip('ALL', this.i18n.t('all_count', { n: items.length }));
        for (const [grp, cnt] of counts.entries()) {
            addChip(grp, `${grp} (${cnt})`);
        }
        container.replaceChildren(frag);
    }

    applyFilters() {
        const q = this.searchQuery;

        this.filteredLive = this.allLive.filter((ch) => {
            if (this.selectedLiveCategory !== 'ALL' && (ch.group || 'Général') !== this.selectedLiveCategory) return false;
            if (q && !ch.name.toLowerCase().includes(q) && !(ch.group || '').toLowerCase().includes(q)) return false;
            return true;
        });

        this.filteredMovies = this.allMovies.filter((m) => {
            if (this.selectedMovieCategory !== 'ALL' && (m.group || 'Général') !== this.selectedMovieCategory) return false;
            if (q && !m.name.toLowerCase().includes(q)) return false;
            return true;
        });

        this.filteredSeries = this.allSeries.filter((s) => {
            if (this.selectedSeriesCategory !== 'ALL' && (s.group || 'Général') !== this.selectedSeriesCategory) return false;
            if (q && !s.name.toLowerCase().includes(q)) return false;
            return true;
        });

        this.dom.liveFilteredCount.textContent = String(this.filteredLive.length);
        this.dom.moviesCount.textContent = this.i18n.t('films_count', { n: this.filteredMovies.length });
        this.dom.seriesCount.textContent = this.i18n.t('series_count', { n: this.filteredSeries.length });

        this.liveVirtual.setItems(this.filteredLive, true);
        this.moviesVirtual.setItems(this.filteredMovies, true);
        this.seriesVirtual.setItems(this.filteredSeries, true);
        this.epgVirtual.setItems(this.filteredLive, true);
        this.renderFavorites();
    }

    buildChannelRow(ch) {
        const row = document.createElement('div');
        const isActive = this.activeChannel?.id === ch.id;
        const isFav = this.isFavorite(ch.id);
        row.className = `ch-row ${isActive ? 'active' : ''}`;
        row.dataset.chId = ch.id;
        row.tabIndex = 0;

        const epg = this.pm.getNowNext(ch);
        const subText = epg?.current ? epg.current.title : (ch.group || 'Direct');

        const logoHtml = ch.logo
            ? `<img class="ch-logo" src="${escapeAttr(ch.logo)}" referrerpolicy="no-referrer" onerror="window.mdskImgFallback(this)"><div class="ch-logo-fallback" style="display:none">${escapeHtml(ch.name.slice(0, 2).toUpperCase())}</div>`
            : `<div class="ch-logo-fallback">${escapeHtml(ch.name.slice(0, 2).toUpperCase())}</div>`;

        row.innerHTML = `
            ${logoHtml}
            <div class="ch-meta">
                <div class="ch-name">${escapeHtml(ch.name)}</div>
                <div class="ch-epg-sub">${escapeHtml(subText)}</div>
            </div>
            <button class="ch-fav-btn ${isFav ? 'is-fav' : ''}" title="Favori">
                <i class="fa-${isFav ? 'solid' : 'regular'} fa-heart"></i>
            </button>
        `;

        row.addEventListener('click', (e) => {
            if (e.target.closest('.ch-fav-btn')) {
                e.stopPropagation();
                this.toggleFavorite(ch);
                return;
            }
            this.playItem(ch);
        });

        return row;
    }

    buildPosterCard(item) {
        const card = document.createElement('div');
        card.className = 'poster-card';
        card.tabIndex = 0;
        const imgHtml = item.logo
            ? `<img src="${escapeAttr(item.logo)}" referrerpolicy="no-referrer" onerror="window.mdskImgFallback(this)"><div class="poster-placeholder" style="display:none"><i class="fa-solid fa-film"></i></div>`
            : `<div class="poster-placeholder"><i class="fa-solid fa-film"></i></div>`;

        const ratingHtml = item.rating ? `<span class="poster-badge"><i class="fa-solid fa-star"></i> ${escapeHtml(String(item.rating))}</span>` : '';

        card.innerHTML = `
            <div class="poster-img-wrap">
                ${imgHtml}
                ${ratingHtml}
            </div>
            <div class="poster-body">
                <div class="poster-title" title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</div>
                <div class="poster-sub">${escapeHtml(item.group || item.kind)}</div>
            </div>
        `;

        card.addEventListener('click', () => {
            if (item.isSeriesContainer) {
                this.openSeriesModal(item);
            } else {
                this.switchView('live');
                this.playItem(item);
            }
        });
        return card;
    }

    buildEpgGuideRow(ch) {
        const row = document.createElement('div');
        row.className = 'epg-row';
        const epg = this.pm.getNowNext(ch);
        const nowTitle = epg?.current ? `${formatClock(epg.current.start)} - ${epg.current.title}` : 'Programme indisponible';
        const nextTitle = epg?.next ? `${formatClock(epg.next.start)} - ${epg.next.title}` : '—';

        row.innerHTML = `
            <div class="epg-row-ch">
                <div class="ch-logo-fallback">${escapeHtml(ch.name.slice(0, 2).toUpperCase())}</div>
                <span>${escapeHtml(ch.name)}</span>
            </div>
            <div class="epg-row-progs">
                <div class="epg-slot now"><small>EN COURS</small><div>${escapeHtml(nowTitle)}</div></div>
                <div class="epg-slot"><small>À SUIVRE</small><div>${escapeHtml(nextTitle)}</div></div>
            </div>
        `;
        row.addEventListener('click', () => {
            this.switchView('live');
            this.playItem(ch);
        });
        return row;
    }

    async openSeriesModal(seriesItem) {
        const modal = document.getElementById('modal-series');
        const titleEl = document.getElementById('series-modal-title');
        const bodyEl = document.getElementById('series-modal-body');

        titleEl.textContent = seriesItem.name;
        bodyEl.innerHTML = '<div style="padding:30px;text-align:center"><div class="spinner" style="margin:0 auto 12px"></div><p>Chargement des saisons et épisodes...</p></div>';
        modal.classList.remove('hidden');

        try {
            const { info, seasons } = await this.pm.fetchXtreamSeriesEpisodes(seriesItem);
            const seasonKeys = Object.keys(seasons).sort((a, b) => Number(a) - Number(b));
            if (seasonKeys.length === 0) {
                bodyEl.innerHTML = '<p class="muted">Aucun épisode trouvé pour cette série.</p>';
                return;
            }

            let activeSeason = seasonKeys[0];
            const renderSeason = () => {
                const eps = seasons[activeSeason] || [];
                bodyEl.innerHTML = `
                    <p class="muted" style="margin-bottom:14px">${escapeHtml(info.plot || seriesItem.plot || '')}</p>
                    <div class="vod-cats-strip" id="season-tabs">
                        ${seasonKeys.map((s) => `<button class="chip-btn ${s === activeSeason ? 'active' : ''}" data-s="${s}">Saison ${s}</button>`).join('')}
                    </div>
                    <div class="episode-list" id="ep-list"></div>
                `;
                bodyEl.querySelectorAll('#season-tabs .chip-btn').forEach((btn) => {
                    btn.addEventListener('click', () => { activeSeason = btn.dataset.s; renderSeason(); });
                });
                const listEl = bodyEl.querySelector('#ep-list');
                eps.forEach((ep) => {
                    const row = document.createElement('div');
                    row.className = 'episode-row';
                    row.innerHTML = `<div><strong>E${ep.episodeNum || 1} — ${escapeHtml(ep.episodeTitle)}</strong><div class="muted">${escapeHtml(ep.duration || '')}</div></div><button class="btn btn-primary btn-sm"><i class="fa-solid fa-play"></i> Lire</button>`;
                    row.addEventListener('click', () => {
                        modal.classList.add('hidden');
                        this.switchView('live');
                        this.playItem(ep);
                    });
                    listEl.appendChild(row);
                });
            };
            renderSeason();
        } catch (err) {
            bodyEl.innerHTML = `<p class="muted">${escapeHtml(err.message)}</p>`;
        }
    }

    playItem(item, options = {}) {
        this.activeChannel = item;
        this.dom.playerIdle.classList.add('hidden');
        this.dom.playerError.classList.add('hidden');
        this.dom.playerLoader.classList.remove('hidden');

        this.dom.osdTitle.textContent = item.name;
        this.dom.osdSub.textContent = item.group || 'Lecture';
        if (item.logo) {
            this.dom.osdLogo.src = item.logo;
            this.dom.osdLogo.hidden = false;
        } else {
            this.dom.osdLogo.hidden = true;
        }

        const isLive = item.kind === 'live';
        this.dom.osdLiveBadge.classList.toggle('hidden', !isLive);
        this.dom.vodSeekRow.classList.toggle('hidden', isLive);
        this.dom.selectSpeed.hidden = isLive;

        this.updateOsdFavIcon();
        this.updateEpgNowPanel(item);
        this.dom.liveVirtualContainer.querySelectorAll('.ch-row.active').forEach((el) => el.classList.remove('active'));
        this.dom.liveVirtualContainer.querySelectorAll('.ch-row').forEach((el) => {
            if (el.dataset.chId === item.id) el.classList.add('active');
        });

        const historyEntry = this.prefs.history.find((h) => h.id === item.id);
        const startTime = !isLive && historyEntry?.progress > 10 ? historyEntry.progress : 0;

        this._lastProgressSaveAt = Date.now();
        this.saveHistoryProgress(item, startTime, historyEntry?.duration || 0, false);
        this.player.play(item, { ...options, startTime });

        if (this.currentView !== 'live') {
            this.dom.miniDock.classList.remove('hidden');
            this.dom.miniDockTitle.textContent = item.name;
        }
    }

    handlePlayerState(state) {
        // Never show a buffering message or blocking overlay during playback
        if (state === 'loading') {
            this.dom.playerLoader.classList.remove('hidden');
        } else {
            this.dom.playerLoader.classList.add('hidden');
        }

        if (state === 'playing') {
            this.dom.playerError.classList.add('hidden');
            this.dom.btnPlayPause.innerHTML = '<i class="fa-solid fa-pause"></i>';
            if (navigator.wakeLock && !this.wakeLock) {
                navigator.wakeLock.request('screen').then((wl) => { this.wakeLock = wl; }).catch(() => {});
            }
        } else if (state === 'paused' || state === 'ended') {
            this.dom.btnPlayPause.innerHTML = '<i class="fa-solid fa-play"></i>';
            if (this.wakeLock) {
                this.wakeLock.release().catch(() => {});
                this.wakeLock = null;
            }
        }
    }

    updateTrackSelectors({ levels = [], currentLevel, audioTracks = [], currentAudio, subtitleTracks = [], currentSubtitle }) {
        if (levels.length > 1) {
            this.dom.selectQuality.hidden = false;
            this.dom.selectQuality.innerHTML = `<option value="-1">Auto</option>` +
                levels.map((l) => `<option value="${l.index}">${l.label}</option>`).join('');
            this.dom.selectQuality.value = String(currentLevel ?? -1);
        } else {
            this.dom.selectQuality.hidden = true;
        }

        if (audioTracks.length > 1) {
            this.dom.selectAudio.hidden = false;
            this.dom.selectAudio.innerHTML = audioTracks.map((a) => `<option value="${a.index}">${escapeHtml(a.label)}</option>`).join('');
            this.dom.selectAudio.value = String(currentAudio ?? 0);
        } else {
            this.dom.selectAudio.hidden = true;
        }

        if (subtitleTracks.length > 0) {
            this.dom.selectSubtitle.hidden = false;
            this.dom.selectSubtitle.innerHTML = `<option value="-1">Sous-titres: Off</option>` +
                subtitleTracks.map((s) => `<option value="${s.index}">${escapeHtml(s.label)}</option>`).join('');
            this.dom.selectSubtitle.value = String(currentSubtitle ?? -1);
        } else {
            this.dom.selectSubtitle.hidden = true;
        }
    }

    renderStats(s) {
        document.getElementById('st-engine').textContent = s.engine;
        document.getElementById('st-res').textContent = s.width ? `${s.width}×${s.height}` : '-';
        document.getElementById('st-bitrate').textContent = s.bitrateKbps ? `${s.bitrateKbps} kbps` : 'Auto';
        document.getElementById('st-buffer').textContent = `${s.buffered} s`;
        document.getElementById('st-dropped').textContent = `${s.droppedFrames} / ${s.totalFrames}`;
    }

    updateEpgNowPanel(item) {
        const epg = this.pm.getNowNext(item);
        if (!epg || !epg.current) {
            this.dom.epgNowTitle.textContent = item.name;
            this.dom.epgNowDesc.textContent = item.group || 'Aucune donnée EPG associée à cette chaîne.';
            this.dom.epgNowTime.textContent = 'DIRECT';
            this.dom.epgNowBar.style.width = '100%';
            this.dom.epgNextTitle.textContent = epg?.next ? `${formatClock(epg.next.start)} — ${epg.next.title}` : '—';
            return;
        }
        this.dom.epgNowTitle.textContent = epg.current.title;
        this.dom.epgNowDesc.textContent = epg.current.desc || epg.current.category || 'En cours de diffusion';
        this.dom.epgNowTime.textContent = `${formatClock(epg.current.start)} - ${formatClock(epg.current.stop)}`;
        this.dom.epgNowBar.style.width = `${epg.progress.toFixed(1)}%`;
        this.dom.epgNextTitle.textContent = epg.next ? `${formatClock(epg.next.start)} — ${epg.next.title}` : '—';
    }

    zapChannel(delta) {
        if (this.filteredLive.length === 0) return;
        const idx = this.activeChannel ? this.filteredLive.findIndex((c) => c.id === this.activeChannel.id) : -1;
        const nextIdx = (idx + delta + this.filteredLive.length) % this.filteredLive.length;
        this.liveVirtual.scrollToIndex(nextIdx);
        this.playItem(this.filteredLive[nextIdx]);
    }

    togglePlayPause() {
        const v = this.dom.video;
        if (v.paused) v.play().catch(() => {});
        else v.pause();
    }

    toggleMute() {
        const v = this.dom.video;
        v.muted = !v.muted;
        this.updateMuteIcon();
    }

    updateMuteIcon() {
        const v = this.dom.video;
        this.dom.btnMute.innerHTML = v.muted || v.volume === 0
            ? '<i class="fa-solid fa-volume-xmark"></i>'
            : '<i class="fa-solid fa-volume-high"></i>';
    }

    toggleFullscreen() {
        if (!document.fullscreenElement) {
            this.dom.playerStage.requestFullscreen?.().catch(() => {});
        } else {
            document.exitFullscreen?.().catch(() => {});
        }
    }

    async togglePiP() {
        try {
            if (document.pictureInPictureElement) await document.exitPictureInPicture();
            else if (this.dom.video.readyState >= 2) await this.dom.video.requestPictureInPicture();
        } catch {
            this.toast('Picture-in-Picture non disponible sur ce flux.', true);
        }
    }

    isFavorite(id) {
        return this.prefs.favorites.includes(id);
    }

    toggleFavorite(item) {
        const idx = this.prefs.favorites.indexOf(item.id);
        if (idx >= 0) {
            this.prefs.favorites.splice(idx, 1);
            this.toast(`"${item.name}" retiré des favoris.`);
        } else {
            this.prefs.favorites.unshift(item.id);
            this.toast(`"${item.name}" ajouté aux favoris !`);
        }
        storage.savePrefs(this.prefs);
        this.dom.badgeFav.textContent = formatCount(this.prefs.favorites.length);
        this.updateOsdFavIcon();
        this.liveVirtual.refresh();
        this.renderFavorites();
        this.renderHomeSections();
    }

    updateOsdFavIcon() {
        if (!this.activeChannel) return;
        const fav = this.isFavorite(this.activeChannel.id);
        this.dom.btnOsdFav.innerHTML = `<i class="fa-${fav ? 'solid' : 'regular'} fa-heart"></i>`;
        this.dom.btnOsdFav.classList.toggle('active', fav);
    }

    renderFavorites() {
        const allMap = new Map();
        for (const item of [...this.allLive, ...this.allMovies, ...this.allSeries]) {
            allMap.set(item.id, item);
        }
        const favItems = this.prefs.favorites.map((id) => allMap.get(id)).filter(Boolean);
        this.dom.favTotalCount.textContent = `${favItems.length} favoris`;
        this.favVirtual.setItems(favItems, true);
    }

    saveHistoryProgress(item, progress, duration, refreshHome = true) {
        const list = this.prefs.history.filter((h) => h.id !== item.id);
        list.unshift({
            id: item.id,
            name: item.name,
            logo: item.logo || '',
            url: item.url,
            group: item.group || '',
            kind: item.kind || 'live',
            playlistId: item.playlistId,
            lastWatched: Date.now(),
            progress,
            duration
        });
        this.prefs.history = list.slice(0, 24);
        storage.savePrefs(this.prefs);
        if (refreshHome) this.renderHomeSections();
    }

    renderHomeSections() {
        const history = this.prefs.history || [];
        this.dom.homeContinueSec.hidden = history.length === 0;
        this.dom.homeContinueList.innerHTML = '';
        history.slice(0, 10).forEach((h) => {
            const card = this.buildPosterCard(h);
            card.classList.add('compact');
            this.dom.homeContinueList.appendChild(card);
        });

        const allMap = new Map([...this.allLive, ...this.allMovies].map((i) => [i.id, i]));
        const favItems = this.prefs.favorites.map((id) => allMap.get(id)).filter(Boolean).slice(0, 10);
        this.dom.homeFavSec.hidden = favItems.length === 0;
        this.dom.homeFavList.innerHTML = '';
        favItems.forEach((f) => {
            const card = this.buildPosterCard(f);
            card.classList.add('compact');
            this.dom.homeFavList.appendChild(card);
        });
    }

    renderPlaylistsManager() {
        if (this.pm.playlists.length === 0) {
            this.dom.playlistsCards.innerHTML = '<div class="playlist-card"><p class="muted">Aucune playlist ajoutée pour le moment. Cliquez sur « Nouvelle Playlist » pour commencer.</p></div>';
            return;
        }

        const frag = document.createDocumentFragment();
        for (const pl of this.pm.playlists) {
            const card = document.createElement('div');
            card.className = 'playlist-card';
            const expText = pl.accountInfo?.exp_date
                ? `Exp: ${new Date(Number(pl.accountInfo.exp_date) * 1000).toLocaleDateString('fr-FR')}`
                : '';
            card.innerHTML = `
                <div class="pl-card-head">
                    <div>
                        <h4>${escapeHtml(pl.name)}</h4>
                        <div class="muted" style="font-size:0.78rem;word-break:break-all">${escapeHtml(pl.source || '')}</div>
                    </div>
                    <span class="pl-type-tag">${escapeHtml(pl.type)}</span>
                </div>
                <div class="pl-meta-row">
                    <span><i class="fa-solid fa-tv"></i> ${pl.live?.length || 0} Live</span>
                    <span><i class="fa-solid fa-film"></i> ${pl.movies?.length || 0} Films</span>
                    <span><i class="fa-solid fa-clapperboard"></i> ${pl.series?.length || 0} Séries</span>
                    ${expText ? `<span>${expText}</span>` : ''}
                </div>
                <div class="pl-actions">
                    <button class="btn btn-ghost btn-sm" data-act="toggle">${pl.enabled === false ? 'Activer' : 'Désactiver'}</button>
                    ${pl.url || pl.type === 'xtream' || pl.type === 'stalker' ? '<button class="btn btn-ghost btn-sm" data-act="refresh"><i class="fa-solid fa-rotate"></i> Actualiser</button>' : ''}
                    <button class="btn btn-danger btn-sm" data-act="delete"><i class="fa-solid fa-trash"></i> Supprimer</button>
                </div>
            `;

            card.querySelector('[data-act="toggle"]').addEventListener('click', async () => {
                pl.enabled = pl.enabled === false;
                await storage.savePlaylist(pl);
                this.rebuildIndexes();
            });

            card.querySelector('[data-act="refresh"]')?.addEventListener('click', async () => {
                try {
                    this.toast(`Actualisation de "${pl.name}"...`);
                    let updated;
                    if (pl.type === 'xtream' && pl.xtream) {
                        updated = await this.pm.addXtreamPlaylist({ name: pl.name, ...pl.xtream });
                    } else if (pl.type === 'stalker' && pl.stalker) {
                        updated = await this.pm.addStalkerPlaylist({ name: pl.name, ...pl.stalker });
                    } else if (pl.url) {
                        updated = await this.pm.addUrlOrTextPlaylist({
                            name: pl.name, url: pl.url, format: pl.type, userAgent: pl.userAgent, referer: pl.referer
                        });
                    }
                    if (updated) {
                        updated.id = pl.id;
                        await storage.savePlaylist(updated);
                        this.pm.playlists = await storage.getAllPlaylists();
                        this.rebuildIndexes();
                        this.toast(`"${pl.name}" actualisée !`);
                    }
                } catch (err) {
                    this.toast(err.message, true);
                }
            });

            card.querySelector('[data-act="delete"]').addEventListener('click', async () => {
                await storage.deletePlaylist(pl.id);
                this.pm.playlists = await storage.getAllPlaylists();
                this.rebuildIndexes();
                this.toast(`"${pl.name}" supprimée.`);
            });

            frag.appendChild(card);
        }
        this.dom.playlistsCards.replaceChildren(frag);
    }

    async refreshAllEpg() {
        const urls = this.pm.playlists.map((p) => p.epgUrl).filter(Boolean);
        if (urls.length === 0) {
            return this.openAddModal('epg');
        }
        try {
            this.toast('Actualisation du guide XMLTV...');
            const epg = await this.pm.loadXmltvFromUrl(urls[0]);
            await storage.saveEpg(epg);
            this.rebuildIndexes();
            this.toast(`EPG mis à jour (${epg.count} programmes).`);
        } catch (err) {
            this.toast(err.message, true);
        }
    }

    // MULTI-VIEW (2 OR 4 SIMULTANEOUS STREAMS)
    renderMultiViewCells() {
        this.mvPlayers.forEach((p) => p?.destroyEngine());
        this.mvPlayers = [];
        this.dom.mvGrid.innerHTML = '';

        for (let i = 0; i < this.mvLayout; i++) {
            const cell = document.createElement('div');
            cell.className = `mv-cell ${i === 0 ? 'active-audio' : ''}`;
            cell.innerHTML = `
                <video playsinline muted></video>
                <div class="mv-empty">
                    <i class="fa-solid fa-plus-circle" style="font-size:2rem;color:var(--accent)"></i>
                    <span>Écran ${i + 1}</span>
                    <button class="btn btn-ghost btn-sm">Choisir une chaîne</button>
                </div>
                <div class="mv-overlay">
                    <div class="mv-top">
                        <span class="mv-title">Écran ${i + 1}</span>
                        <div class="row-actions">
                            <button class="osd-btn" data-mv-audio title="Activer le son"><i class="fa-solid fa-volume-xmark"></i></button>
                            <button class="osd-btn" data-mv-pick title="Changer de chaîne"><i class="fa-solid fa-list"></i></button>
                        </div>
                    </div>
                </div>
            `;

            const videoEl = cell.querySelector('video');
            if (i === 0) videoEl.muted = false;

            const pi = new PlayerInstance(videoEl, {
                proxyMode: this.prefs.proxyMode,
                bufferProfile: 'fast',
                resolveStalker: (item) => this.pm.resolveStalkerUrl(item)
            });
            this.mvPlayers[i] = pi;

            cell.querySelector('.mv-empty button').addEventListener('click', () => this.openMvPicker(i));
            cell.querySelector('[data-mv-pick]').addEventListener('click', () => this.openMvPicker(i));
            cell.querySelector('[data-mv-audio]').addEventListener('click', () => {
                this.dom.mvGrid.querySelectorAll('.mv-cell').forEach((c, idx) => {
                    const v = c.querySelector('video');
                    const isTarget = idx === i;
                    v.muted = !isTarget;
                    c.classList.toggle('active-audio', isTarget);
                    c.querySelector('[data-mv-audio]').innerHTML = isTarget
                        ? '<i class="fa-solid fa-volume-high"></i>'
                        : '<i class="fa-solid fa-volume-xmark"></i>';
                });
            });

            this.dom.mvGrid.appendChild(cell);
        }
    }

    openMvPicker(cellIdx) {
        this.mvTargetCell = cellIdx;
        this.dom.mvPickerSearch.value = '';
        this.renderMvPickerList();
        document.getElementById('modal-mv-picker').classList.remove('hidden');
    }

    renderMvPickerList() {
        const q = this.dom.mvPickerSearch.value.trim().toLowerCase();
        const matches = this.allLive.filter((c) => !q || c.name.toLowerCase().includes(q)).slice(0, 120);
        const frag = document.createDocumentFragment();
        for (const ch of matches) {
            const row = document.createElement('div');
            row.className = 'ch-row';
            row.innerHTML = `<div class="ch-meta"><div class="ch-name">${escapeHtml(ch.name)}</div><div class="ch-epg-sub">${escapeHtml(ch.group || '')}</div></div>`;
            row.addEventListener('click', () => {
                const cell = this.dom.mvGrid.children[this.mvTargetCell];
                cell.querySelector('.mv-empty').classList.add('hidden');
                cell.querySelector('.mv-title').textContent = ch.name;
                this.mvPlayers[this.mvTargetCell]?.play(ch);
                document.getElementById('modal-mv-picker').classList.add('hidden');
            });
            frag.appendChild(row);
        }
        this.dom.mvPickerList.replaceChildren(frag);
    }

    switchView(viewName) {
        this.currentView = viewName;
        this.dom.navBtns.forEach((b) => b.classList.toggle('active', b.dataset.view === viewName));
        this.dom.mbBtns.forEach((b) => b.classList.toggle('active', b.dataset.view === viewName));
        this.dom.views.forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
        if (viewName === 'home') this.renderHomeSections();

        const showMini = viewName !== 'live' && Boolean(this.activeChannel);
        this.dom.miniDock.classList.toggle('hidden', !showMini);
    }

    openAddModal(tabName = 'universal') {
        this.switchAddModalTab(tabName);
        document.getElementById('modal-add-playlist').classList.remove('hidden');
    }

    switchAddModalTab(tabName) {
        document.querySelectorAll('#add-modal-tabs .tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
        document.querySelectorAll('#modal-add-playlist .tab-pane').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
    }

    toast(message, isError = false) {
        const el = document.createElement('div');
        el.className = `toast ${isError ? 'error' : ''}`;
        el.textContent = message;
        this.dom.toastStack.appendChild(el);
        setTimeout(() => el.remove(), 4200);
    }
}

function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function escapeAttr(str) {
    return escapeHtml(str);
}

function formatCount(n) {
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
}

function formatTime(sec) {
    if (!isFinite(sec)) return '00:00';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function formatClock(ms) {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

window.mdskImgFallback = (img) => {
    if (!img) return;
    const orig = img.getAttribute('src') || '';
    if (!img.dataset.proxied && window.mdskTv?.hasBackendProxy && /^https?:\/\//i.test(orig)) {
        img.dataset.proxied = '1';
        img.src = `/api/stream?url=${encodeURIComponent(orig)}&raw=true`;
        return;
    }
    img.style.display = 'none';
    if (img.nextElementSibling) img.nextElementSibling.style.display = 'grid';
};

window.mdskTv = new MdskTvApp();

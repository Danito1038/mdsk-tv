/**
 * MDSK TV - High-Performance IndexedDB & Preferences Storage
 * Handles massive IPTV playlists (50k+ items) without blocking the UI thread.
 */

const DB_NAME = 'mdsk_tv_db';
const DB_VERSION = 1;
const STORE_PLAYLISTS = 'playlists';
const STORE_EPG = 'epg';
const PREF_KEY = 'mdsk_tv_prefs_v2';

function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_PLAYLISTS)) {
                db.createObjectStore(STORE_PLAYLISTS, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(STORE_EPG)) {
                db.createObjectStore(STORE_EPG, { keyPath: 'id' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function withStore(storeName, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const res = fn(store);
        tx.oncomplete = () => resolve(res?.result ?? res);
        tx.onerror = () => reject(tx.error);
    });
}

export const storage = {
    async getAllPlaylists() {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_PLAYLISTS, 'readonly');
            const req = tx.objectStore(STORE_PLAYLISTS).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
    },

    async savePlaylist(playlistObj) {
        await withStore(STORE_PLAYLISTS, 'readwrite', (store) => store.put(playlistObj));
    },

    async deletePlaylist(id) {
        await withStore(STORE_PLAYLISTS, 'readwrite', (store) => store.delete(id));
    },

    async saveEpg(epgData) {
        await withStore(STORE_EPG, 'readwrite', (store) => store.put({ id: 'main_epg', updatedAt: Date.now(), ...epgData }));
    },

    async getEpg() {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_EPG, 'readonly');
            const req = tx.objectStore(STORE_EPG).get('main_epg');
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        });
    },

    getPrefs() {
        const defaults = {
            proxyMode: 'auto', // 'auto' | 'always' | 'direct'
            bufferProfile: 'balanced', // 'fast' | 'balanced' | 'antifreeze'
            userAgent: 'VLC/3.0.20 LibVLC/3.0.20',
            parentalPin: '',
            unlockedAdult: false,
            favorites: [],
            history: [], // [{ id, name, logo, url, group, kind, playlistId, lastWatched, progress, duration }]
            activePlaylistId: 'all',
            accentColor: '#00e5a3',
            lang: '',
            monetization: {
                adsensePubId: '',
                adsenseSlotId: '',
                vastTagUrl: '',
                checkoutUrl: ''
            }
        };
        try {
            const raw = localStorage.getItem(PREF_KEY);
            if (!raw) return defaults;
            return { ...defaults, ...JSON.parse(raw) };
        } catch {
            return defaults;
        }
    },

    savePrefs(prefs) {
        try {
            localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
        } catch { /* ignore quota */ }
    }
};

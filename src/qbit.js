// qBittorrent Web API (v2) client: log in, add a magnet with RaveBSD's category, read progress, remove.
// The Web UI wants Referer/Origin to match its own address, so both are sent.
import os from 'node:os';
import { settings } from './config.js';

let sid = '', sidFor = '';
const base = (q = settings.qbit) => String(q.url || '').replace(/\/+$/, '');

async function login(q = settings.qbit) {
    const url = base(q);
    const res = await fetch(url + '/api/v2/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: url, Origin: url },
        body: new URLSearchParams({ username: q.username || '', password: q.password || '' }),
        signal: AbortSignal.timeout(8000),
    });
    const text = (await res.text()).trim();
    if (res.status === 403) throw new Error('qBittorrent refused the login (too many failed tries, wait a while)');
    if (text === 'Fails.' || res.status === 401) throw new Error('Wrong qBittorrent username or password');
    if (!res.ok) throw new Error('qBittorrent login failed (' + res.status + ')');
    // qBittorrent 4 calls the cookie SID, 5 calls it QBT_SID_<port>. With "bypass authentication" there is none.
    const m = (res.headers.get('set-cookie') || '').match(/((?:QBT_)?SID(?:_\d+)?)=([^;]+)/);
    sid = m ? m[1] + '=' + m[2] : ''; sidFor = url;
}

// form: url-encoded fields; multipart: a FormData (fetch writes its own Content-Type with the boundary).
async function call(p, { form, multipart, method = form || multipart ? 'POST' : 'GET' } = {}, retry = true, q = settings.qbit) {
    const url = base(q);
    if (!url) throw new Error('No qBittorrent address set');
    if (sidFor !== url) await login(q);
    const res = await fetch(url + p, {
        method,
        headers: { Referer: url, Origin: url, ...(sid ? { Cookie: sid } : {}), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        body: form ? new URLSearchParams(form) : multipart || undefined,
        signal: AbortSignal.timeout(10000),
    });
    if (res.status === 403 && retry) { sidFor = ''; await login(q); return call(p, { form, multipart, method }, false, q); }
    if (!res.ok) throw new Error('qBittorrent answered ' + res.status);
    const t = await res.text();
    try { return JSON.parse(t); } catch (e) { return t; }
}

export const forgetSession = () => { sidFor = ''; sid = ''; };

// "Found qBittorrent 4.6.5" or throws. over: { url, username, password } to try instead of the saved ones.
export async function testConnection(over) {
    forgetSession();
    try {
        const v = await call('/api/v2/app/version', {}, true, over || settings.qbit);
        return { version: String(v).replace(/^v/, '').trim() };
    } finally { if (over) forgetSession(); } // later calls log in with the saved values again
}

export async function addMagnet(magnet) {
    const category = settings.qbit.category || 'ravebsd';
    // Creating a category that exists answers 409; that is fine.
    await call('/api/v2/torrents/createCategory', { form: { category, savePath: '' } }).catch(() => {});
    let r;
    // 409: qBittorrent already has this torrent. That is fine, RaveBSD will follow it.
    // It stops by itself once its metadata is in (before any file is made), so RaveBSD can check its size against
    // the free space first (jobs.js, the space gate). qBittorrent before 4.5 ignores this and just downloads.
    try { r = await call('/api/v2/torrents/add', { form: { urls: magnet, category, stopCondition: 'MetadataReceived' } }); }
    catch (e) { if (/ 409$/.test(e.message)) return; throw e; }
    if (typeof r === 'string' && /fail/i.test(r)) throw new Error('qBittorrent did not accept the magnet');
}

// A .torrent file itself (private torrents: their tracker address is only in the file).
export async function addTorrentFile(buf, name = 'download.torrent') {
    const category = settings.qbit.category || 'ravebsd';
    await call('/api/v2/torrents/createCategory', { form: { category, savePath: '' } }).catch(() => {});
    const fd = new FormData();
    fd.append('torrents', new Blob([buf], { type: 'application/x-bittorrent' }), name);
    fd.append('category', category);
    // The size is known already: it is added stopped, and RaveBSD starts it once there is room (both names: qBittorrent 5
    // calls it stopped, 4 paused).
    fd.append('stopped', 'true'); fd.append('paused', 'true');
    let r;
    try { r = await call('/api/v2/torrents/add', { multipart: fd }); }
    catch (e) { if (/ 409$/.test(e.message)) return; throw e; }
    if (typeof r === 'string' && /fail/i.test(r)) throw new Error('qBittorrent did not accept the .torrent file');
}

// Every torrent qBittorrent has (any category). Throws when it cannot be reached.
export async function allTorrents() {
    const list = await call('/api/v2/torrents/info');
    if (!Array.isArray(list)) throw new Error('qBittorrent sent no torrent list');
    return list;
}

export async function torrentInfo(hash) {
    const list = await call('/api/v2/torrents/info?hashes=' + encodeURIComponent(hash));
    return Array.isArray(list) ? list[0] || null : null;
}

// Stop / start one torrent: qBittorrent 5 calls it stop/start, 4 pause/resume.
async function startStop(v5, v4, hash) {
    try { await call(`/api/v2/torrents/${v5}`, { form: { hashes: hash } }); }
    catch (e) { if (!/ 404$/.test(e.message)) throw e; await call(`/api/v2/torrents/${v4}`, { form: { hashes: hash } }); }
}
export const stopTorrent = hash => startStop('stop', 'pause', hash);
export const startTorrent = hash => startStop('start', 'resume', hash);

// Set once per start of RaveBSD: qBittorrent reserves a torrent's whole size as it starts (so a full disk stops it at
// the beginning, not at 90 %), and downloads one torrent at a time (the rest wait in its queue). A torrent without
// any activity for a minute (dead: no peers, or still looking for its file list) does not count towards that one
// slot, so it cannot hold up every torrent behind it (dont_count_slow_torrents, slow_torrent_inactive_timer).
let prefsDone = false;
export async function ensurePrefs() {
    if (prefsDone) return;
    try {
        await call('/api/v2/app/setPreferences', { form: { json: JSON.stringify({ preallocate_all: true, queueing_enabled: true, max_active_downloads: 1, dont_count_slow_torrents: true, slow_torrent_inactive_timer: 60 }) } });
        prefsDone = true;
    } catch (e) { console.warn('Could not set qBittorrent\'s preferences: ' + e.message); }
}

// Opens qBittorrent's sockets again on the tunnel as it is now (vpn.js onNewTunnel): it only does that when a setting
// they depend on changes, so the port goes one up and back. An address it is pinned to that this machine no longer has
// (a new WireGuard key brings a new one) is let go; the interface it is pinned to stays. RaveBSD and qBittorrent share
// Gluetun's network, so the addresses here are the ones qBittorrent sees. Resolves false when qBittorrent is away.
export const pause = { ms: 1500 };
export async function rebind() {
    if (!settings.qbit.enabled) return true;
    try {
        const set = o => call('/api/v2/app/setPreferences', { form: { json: JSON.stringify(o) } });
        const p = await call('/api/v2/app/preferences');
        const pinned = p.current_interface_address || '', own = Object.values(os.networkInterfaces()).flat().map(a => a.address);
        const gone = pinned && !/^(0\.0\.0\.0|::)$/.test(pinned) && !own.includes(pinned);
        if (gone) await set({ current_interface_address: '' });
        const port = Number(p.listen_port) || 6881;
        await set({ listen_port: port < 65535 ? port + 1 : port - 1 });
        await new Promise(r => setTimeout(r, pause.ms));
        await set({ listen_port: port });
        await new Promise(r => setTimeout(r, pause.ms));
        await call('/api/v2/torrents/reannounce', { form: { hashes: 'all' } }).catch(() => {});
        console.warn('[vpn] qBittorrent moved to the current tunnel' + (gone ? ' (it was pinned to an address that is gone)' : ''));
        return true;
    } catch (e) { return false; }
}

export const removeTorrent = (hash, deleteFiles) =>
    call('/api/v2/torrents/delete', { form: { hashes: hash, deleteFiles: deleteFiles ? 'true' : 'false' } });

// States where every piece is there (qBittorrent 4 says paused, 5 says stopped).
export const isComplete = t => !!t && (t.progress >= 1 || /^(uploading|stalledUP|pausedUP|stoppedUP|queuedUP|forcedUP|checkingUP)$/.test(t.state));

// qBittorrent's path for the files, as RaveBSD sees it (the two containers may mount the disk differently).
export function mapPath(p) {
    const from = String(settings.qbit.mapFrom || '').replace(/\/+$/, ''), to = String(settings.qbit.mapTo || '').replace(/\/+$/, '');
    if (from && (p === from || p.startsWith(from + '/'))) return to + p.slice(from.length);
    return p;
}

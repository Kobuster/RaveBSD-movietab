// qBittorrent search plugins, run as RaveBSD sources. Drop a plugin's .py file into SCRAPERS_DIR/qbt/ (./scrapers/qbt
// next to compose.yaml); it is picked up within 10 seconds, no restart. No conversion: the file is run as it is,
// with qBittorrent's own helper files (src/nova/), so a plugin that works in qBittorrent works here.
//
// Which searches a plugin answers comes from its supported_categories, qBittorrent's fixed list:
//   books -> eBooks and audiobooks, movies, tv, anime, music, games, software, pictures -> the tab of that name.
// A plugin that lists only "all" (or nothing) is a general torrent search: it runs in every tab, but only while
// "Include general torrent search" is on in Settings > Libraries, and is asked for "all".
//
// Each search starts the plugin as its own Python process (src/nova/run.py). On the page it may run up to
// LONG_MS (2 minutes), its results showing as they arrive; the JSON API stops it after TIMEOUT_MS. Whatever it
// printed by then still counts. Its .torrent links are fetched only when a result is used (download, magnet copy),
// through the plugin's own download_torrent() when it has one (private trackers log in there).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MODES, modesForCategories, qbtCategoryOf, modeInfo } from './kinds.js';
import { storeTorrent, magnetFor, hexHash, MAX_BYTES } from './torrentfile.js';

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'nova', 'run.py');
const PYTHON = process.env.PYTHON || 'python3';
export const QBT_CATEGORIES = ['all', 'anime', 'books', 'games', 'movies', 'music', 'pictures', 'software', 'tv'];
export const TIMEOUT_MS = 28e3;       // plain (JSON API) searches: under the search's own 30 s deadline
export const LONG_MS = 120e3;         // page searches: results stream in while the plugin runs
const INFO_MS = 15e3, DOWNLOAD_MS = 9e3; // DOWNLOAD_MS: one of up to 3 tries at a .torrent
const MAX_OUT = 4e6;                  // bytes of output read from one run

// ── Running Python ───────────────────────────────────────────────────────────
// Resolves { out, err, code, timedOut }. Never rejects: a missing Python or a crash is in err.
export function runPy(args, ms, onLine) {
    return new Promise(resolve => {
        let out = '', err = '', buf = '', done = false, timedOut = false, size = 0;
        let child;
        try {
            prepareHome();
            child = spawn(PYTHON, ['-I', '-B', RUNNER, ...args], {
                // -I keeps PYTHONPATH and the user's site-packages out; -B: no __pycache__ in the (read-only) plugin folder.
                env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME, LANG: 'C.UTF-8', PYTHONIOENCODING: 'utf-8', ...(CA_FILE ? { SSL_CERT_FILE: CA_FILE } : {}) },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (e) { return resolve({ out: '', err: e.message, code: -1, timedOut: false }); }
        const end = code => {
            if (done) return; done = true; clearTimeout(timer);
            if (buf && onLine) onLine(buf);
            resolve({ out, err: err.slice(-4000), code, timedOut });
        };
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, ms);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', d => {
            size += d.length;
            if (size > MAX_OUT) { child.kill('SIGKILL'); return; }
            out += d;
            if (onLine) { buf += d; const lines = buf.split('\n'); buf = lines.pop(); lines.forEach(onLine); }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', d => { if (err.length < 64e3) err += d; });
        child.on('error', e => { err += e.code === 'ENOENT' ? `Python 3 (${PYTHON}) is not installed in this image` : e.message; end(-1); });
        child.on('close', code => end(code));
    });
}
// The system's certificates, for plugins' HTTPS (Node carries its own; Python uses the system's).
const CA_FILE = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt'].find(f => { try { return fs.statSync(f).size > 0; } catch (e) { return false; } }) || '';
// qBittorrent gives plugins a data folder in its home; some plugins (academictorrents) expect it to exist.
const HOME = process.env.HOME || '/tmp';
let homeReady = false;
function prepareHome() {
    if (homeReady) return;
    try { fs.mkdirSync(path.join(HOME, '.local', 'share', 'qbit_plugins_data'), { recursive: true }); homeReady = true; } catch (e) { /* the plugin reports it */ }
}

// The last meaningful line of a Python error, for the admin panel. A missing package is said plainly.
// A site that could not be reached is the cause, not what the plugin tripped over next: qBittorrent's retrieve_url
// only logs "Retrieve URL error. Reason: '...'. URL: '...'." and hands back an empty page, which most plugins then
// fail to read (IndexError, KeyError and the like). That first unreachable address is named instead.
export function lastError(err) {
    const text = String(err || '');
    const mod = text.match(/ModuleNotFoundError: No module named '([^']+)'/);
    if (mod) return `needs the Python package "${mod[1].split('.')[0]}", which is not in the image`;
    if (/CERTIFICATE_VERIFY_FAILED/.test(text)) return 'could not check the site\'s HTTPS certificate (no certificates in the image?)';
    const unreachable = text.match(/Retrieve URL error\. Reason: '(.*?)'\. URL: '(.*?)'/);
    if (unreachable) return `could not reach ${hostOf(unreachable[2])}: ${why(unreachable[1])}`;
    return text.trim().split('\n').filter(l => l.trim() && !/^\s/.test(l) && !/Warning:/.test(l)).pop() || '';
}
const hostOf = u => { try { return new URL(u).host; } catch (e) { return u.slice(0, 80) || 'the site'; } };
// urllib's reasons in plain words where they are common; anything else as it came.
function why(reason) {
    if (/Name or service not known|Temporary failure in name resolution|nodename nor servname|No address associated/i.test(reason)) return 'its address does not resolve (the site may be gone, or have moved)';
    if (/timed out/i.test(reason)) return 'it did not answer in time';
    if (/Connection refused/i.test(reason)) return 'it refused the connection';
    if (/Connection reset/i.test(reason)) return 'it dropped the connection';
    // urllib sometimes has no reason at all ('<none>', 'None'): usually a site that is down.
    if (!reason || /^<?none>?$/i.test(reason.trim())) return 'it gave no reason (often a site that is down)';
    return reason.slice(0, 120);
}
// Errors a plugin printed but did not raise (qBittorrent's retrieve_url only logs a failed request and returns "").
const printedError = err => String(err || '').split('\n').some(l => /error|exception|traceback|failed|refused|timed out/i.test(l) && !/Warning:/.test(l));

// ── Result lines ─────────────────────────────────────────────────────────────
// prettyPrinter's line: link|name (URL-quoted)|size in bytes|seeds|leech|engine url|description page|publish date
export function parseLine(line) {
    const f = String(line).replace(/\r$/, '').split('|');
    if (f.length < 6) return null;
    const link = f[0].trim();
    if (!/^(magnet:\?|https?:\/\/)/i.test(link)) return null;
    let name;
    try { name = decodeURIComponent(f[1]); } catch (e) { name = f[1]; }
    name = name.replace(/\s+/g, ' ').trim();
    if (!name) return null;
    const num = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.round(n) : -1; };
    return { link, name, size: num(f[2]), seeds: num(f[3]), leech: num(f[4]), engine: f[5].trim(), desc: (f[6] || '').trim(), date: num(f[7]) };
}

// Release names ("Night.of.the.Living.Dead.1968.1080p.BluRay.x264-GRP") made into a title and a year for naming
// and matching. The full name stays on the result, so nothing is lost when this guesses wrong.
const TAGS = /(^|\s)(2160p|1080p|1080i|720p|576p|480p|4k|uhd|hdr|bluray|blu ray|bdrip|brrip|bdremux|remux|webrip|web dl|webdl|web|hdtv|hdrip|dvdrip|dvdscr|dvd|x264|x265|h 264|h 265|h264|h265|hevc|avc|xvid|divx|aac|ac3|dts|ddp?5 1|atmos|proper|repack|extended|unrated|remastered|complete|multi|subs?|dubbed|s\d{1,2}(e\d{1,3})?|season \d+|flac|mp3|320|v0|24bit|16bit|epub|pdf|mobi|azw3|m4b|unabridged|abridged|iso|gog|x64|x86|v\d+(?: \d+)*|build \d+|update \d+|dlcs?|repack|win(dows)?|linux|mac(os)?|portable|incl)(?=\s|$)/i;
export function parseRelease(name) {
    let s = String(name || '').trim();
    const full = s;
    s = s.replace(/\.(mkv|mp4|avi|torrent|zip|rar|7z)$/i, '');
    // Dots and underscores between words, as release names have them (but "Dr. Strangelove" keeps its dot).
    if (!/\s/.test(s) || (s.match(/[._]/g) || []).length >= 3) s = s.replace(/[._]+/g, ' ');
    s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim();
    let cut = s.length, year = '';
    // A year after the start ("2001 A Space Odyssey 1968" keeps its title).
    const y = /(?:^|[\s(])((?:18|19|20)\d{2})(?=[\s)]|$)/g;
    let m;
    while ((m = y.exec(s))) { if (m.index + m[0].length - 4 > 0) { year = m[1]; cut = Math.min(cut, m.index); break; } }
    const t = s.match(TAGS);
    if (t && t.index > 0) cut = Math.min(cut, t.index);
    let title = s.slice(0, cut).replace(/[\s\-–(:,]+$/, '').trim();
    if (!title) title = s || full;
    return { title, year };
}

// The format a release name mentions ("...1080p.x264.mkv", "[FLAC]", "ISO"), the tab's own formats first. '' when none.
const ANY_FORMAT = ['mkv', 'mp4', 'avi', 'webm', 'epub', 'pdf', 'mobi', 'azw3', 'm4b', 'flac', 'mp3', 'iso', '7z', 'exe', 'deb', 'cbz', 'cbr'];
export function formatOf(name, mode) {
    const words = new Set(String(name || '').toLowerCase().split(/[^a-z0-9]+/));
    return [...modeInfo(mode).formats, ...ANY_FORMAT].find(f => words.has(f)) || '';
}

// ── Plugins ──────────────────────────────────────────────────────────────────
const infos = new Map();   // file -> { mtime, info, error }
const pending = new Map(); // token -> { file, url, name } for .torrent links (never sent to the page: they may hold passkeys)
const PENDING_MAX = 5000;
let problems = [];

const idFor = (stem, used) => {
    const base = ('qbt' + stem.toLowerCase().replace(/[^a-z0-9]/g, '')).slice(0, 29);
    let id = base, n = 2;
    while (used.has(id)) id = base + n++;
    used.add(id);
    return id;
};

async function infoOf(file) {
    let st;
    try { st = fs.statSync(file); } catch (e) { return null; }
    const known = infos.get(file);
    if (known && known.mtime === st.mtimeMs) return known;
    const r = await runPy(['info', file], INFO_MS);
    let info = null, error = '';
    try {
        info = JSON.parse(r.out.trim().split('\n').pop());
        if (!info || typeof info.name !== 'string' || !info.name.trim()) throw new Error('no name');
    } catch (e) { info = null; error = r.timedOut ? 'took too long to load' : lastError(r.err) || 'could not be read as a qBittorrent plugin'; }
    if (info && info.categories) {
        const bad = info.categories.filter(c => !QBT_CATEGORIES.includes(c));
        if (bad.length) { error = `unknown categories: ${bad.join(', ')} (qBittorrent only knows ${QBT_CATEGORIES.join(', ')})`; info = null; }
    }
    const entry = { mtime: st.mtimeMs, info, error };
    if (error) console.warn(`qBittorrent plugin ${path.basename(file)} was skipped: ${error}`);
    infos.set(file, entry);
    return entry;
}

// The plugins in dir as scraper definitions (the shape src/scrapers.js uses), plus what failed to load.
export async function loadPlugins(dir) {
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => /\.py$/.test(f) && !/^[_.]/.test(f)).sort().map(f => path.join(dir, f)); } catch (e) { /* no folder */ }
    for (const f of [...infos.keys()]) if (!files.includes(f)) infos.delete(f);
    const defs = [], errs = [], used = new Set();
    for (const file of files) {
        const e = await infoOf(file);
        if (!e) continue;
        if (e.error) { errs.push({ file: 'qbt/' + path.basename(file), from: 'yours', error: e.error }); continue; }
        const cats = e.info.categories;
        const specific = (cats || []).filter(c => c !== 'all');
        const pick = mode => catFor(cats, mode);
        const general = !specific.length;
        const kinds = general ? [...MODES] : modesForCategories(specific);
        defs.push({
            id: idFor(path.basename(file, '.py'), used), name: e.info.name.trim().slice(0, 60), kinds, general,
            about: general ? 'Torrents · general search, every tab' : `Torrents · ${specific.join(', ')}`,
            colour: '', timeout: TIMEOUT_MS + 2e3, file: 'qbt/' + path.basename(file), from: 'yours', qbt: true, slow: true,
            search: (query, ctx) => searchPlugin(file, pick(ctx.mode), query, ctx),
            resolve: (r, ctx) => resolvePlugin(r, ctx),
        });
    }
    problems = errs;
    return { defs, problems: errs };
}
export const pluginProblems = () => problems.slice();

// The category a plugin is asked for in a tab: the tab's own if it lists it, else "all" (also for plugins that list
// no categories, which run.py then calls with search(what)), else the first it lists (a tab you assigned by hand).
export function catFor(cats, mode) {
    const want = qbtCategoryOf(mode);
    if (!cats || cats.includes(want)) return want;
    return cats.includes('all') ? 'all' : cats[0];
}

async function searchPlugin(file, cat, query, ctx) {
    const rows = [];
    const limit = ctx.timeLimit || TIMEOUT_MS;
    // On the page, rows go out every 2 seconds while the plugin runs (ctx.partial), not only at the end.
    let sent = 0, timer = null;
    const flush = () => { timer = null; if (ctx.partial && rows.length > sent) { sent = rows.length; ctx.partial(toResults(rows, ctx.mode)); } };
    const r = await runPy(['search', file, cat, query], limit, line => {
        const p = parseLine(line);
        if (p && rows.length < 300) { p.file = file; rows.push(p); if (ctx.partial && !timer) timer = setTimeout(flush, 2000); }
    });
    clearTimeout(timer);
    if (!rows.length) {
        // Nothing found is only "nothing found" when the plugin had no trouble getting there.
        if (r.timedOut) throw Object.assign(new Error(`no results in ${Math.round(limit / 1000)} s`), { timeout: true });
        if (r.code !== 0 || printedError(r.err)) throw new Error(lastError(r.err) || 'the plugin failed');
    }
    if (r.timedOut) ctx.log(`stopped after ${Math.round(limit / 1000)}s with ${rows.length} results`);
    return toResults(rows, ctx.mode);
}

function toResults(rows, mode) {
    // Most seeded first, as qBittorrent's own list is usually read.
    return [...rows].sort((a, b) => b.seeds - a.seeds).slice(0, 100).map(p => {
        const { title, year } = parseRelease(p.name);
        const out = {
            title, year, release: p.name, filesize: p.size > 0 ? p.size : 0, format: formatOf(p.name, mode),
            seeds: p.seeds, leech: p.leech,
            pageUrl: /^https?:\/\//i.test(p.desc) ? p.desc : '',
        };
        if (/^magnet:/i.test(p.link)) {
            const hash = hexHash(p.link);
            if (hash) { out.magnet = p.link; out.infoHash = hash; }
        } else {
            // One token per row, kept across the partial snapshots of a running search.
            const token = p.token || (p.token = crypto.randomBytes(9).toString('hex'));
            pending.set(token, { file: p.file, url: p.link, name: p.name });
            if (pending.size > PENDING_MAX) pending.delete(pending.keys().next().value);
            out.torrentToken = token;
        }
        return out;
    }).filter(o => o.magnet || o.torrentToken);
}

// A .torrent link becomes a stored file and a magnet with the same hash (see torrentfile.js).
// One try at the .torrent: the plugin's own download_torrent() (or qBittorrent's helper), then the file it wrote.
async function fetchTorrentOnce(p, ms) {
    const out = await runPy(['download', p.file, p.url], ms);
    // download_torrent() prints "<path> <url>"; the path is the first word.
    const line = out.out.trim().split('\n').filter(l => l.trim()).pop() || '';
    const file = line.split(' ')[0];
    if (!file || !path.isAbsolute(file)) throw new Error(out.timedOut ? `no .torrent in ${Math.round(ms / 1000)} s` : lastError(out.err) || 'the plugin gave no .torrent');
    let buf;
    try {
        // Only temporary files the plugin just wrote (helpers.download_file uses the system temp folder).
        const real = fs.realpathSync(file);
        if (!/^\/tmp\//.test(real)) throw new Error('outside /tmp');
        if (fs.statSync(real).size > MAX_BYTES) throw new Error('too big');
        buf = fs.readFileSync(real);
    } finally { fs.rm(file, { force: true }, () => {}); }
    // A site that sends an error page instead (saved under a .torrent name) is caught here.
    try { return await storeTorrent(buf); } catch (e) { throw new Error('the site sent something that is not a .torrent'); }
}

// A .torrent link becomes a stored file and a magnet with the same hash (see torrentfile.js). Sites behind a VPN are
// often slow or refuse once, so it is tried up to 3 times (the whole lookup stays within the 30 s a file link gets).
async function resolvePlugin(r, ctx) {
    if (r.magnet || !r.torrentToken) return;
    const p = pending.get(r.torrentToken);
    if (!p) throw new Error('this result is too old, search again');
    let t, why = '';
    for (let n = 1; n <= 3 && !t; n++) {
        try { t = await fetchTorrentOnce(p, DOWNLOAD_MS); }
        catch (e) { why = e.message; if (n < 3) await new Promise(ok => setTimeout(ok, 500 * n)); }
    }
    if (!t) throw new Error(why + ' (3 tries)');
    r.magnet = magnetFor(t); r.infoHash = t.hash; r.torrentFile = true;
    if (!r.filesize && t.size) r.filesize = t.size;
    pending.delete(r.torrentToken);
    ctx.log(`got the .torrent for ${t.name || t.hash}${t.private ? ' (private)' : ''}`);
}

// One torrent, one download: the same torrent found again joins its running download, and a torrent given up
// fails every download that follows it with the real reason. Untracked torrents and leftover files are listed
// (never a shelf, never a torrent's own files, nothing at all while qBittorrent is away), removed only on request,
// and announced by a notice. Against a stand-in qBittorrent. Run: node test/untracked.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-untracked-'));
const dl = path.join(root, 'dl');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = c => c.repeat(40);
const old = Math.floor(Date.now() / 1000) - 3600;
const torrents = {
    [hash('a')]: { name: 'Followed', progress: 0, state: 'downloading', size: 10, added_on: old },
    [hash('b')]: { name: 'Orphan', progress: 0, state: 'stoppedDL', size: 5e6, added_on: old, category: 'ravebsd' },
    [hash('c')]: { name: 'Brand new', progress: 0, state: 'metaDL', size: 0, added_on: Math.floor(Date.now() / 1000) },
    [hash('d')]: { name: 'Shared dead', progress: 0, state: 'metaDL', size: 0, added_on: old },
};
const deleted = [];
let away = false;
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
        if (away) { res.statusCode = 502; return res.end(''); }
        const form = new URLSearchParams(body);
        if (url.pathname === '/api/v2/auth/login') { res.setHeader('Set-Cookie', 'SID=t'); return res.end('Ok.'); }
        if (url.pathname === '/api/v2/torrents/delete') {
            const h = form.get('hashes'); deleted.push(h[0]);
            // Like qBittorrent: with deleteFiles its files go too.
            if (torrents[h] && form.get('deleteFiles') === 'true') fs.rmSync(path.join(dl, torrents[h].name), { recursive: true, force: true });
            delete torrents[h]; return res.end('');
        }
        if (url.pathname === '/api/v2/torrents/add') return res.end('Ok.');
        if (url.pathname !== '/api/v2/torrents/info') return res.end('');
        const one = url.searchParams.get('hashes');
        const list = Object.entries(torrents).filter(([h]) => !one || h === one).map(([h, t]) => ({ ...t, hash: h, save_path: dl, content_path: path.join(dl, t.name) }));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(list));
    });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));

// The download folder, with the audiobook shelf inside it (one parent folder for everything).
const shelfDir = path.join(dl, 'audiobooks');
const write = (p, n = 2e6) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(n, 1)); };
write(path.join(dl, 'Followed', 'a.mp3'));
write(path.join(dl, 'Orphan', 'b.mp3'));
write(path.join(shelfDir, 'Author', 'Book', 'kept.mp3'));
write(path.join(dl, 'Leftover', 'x.mp3'));
write(path.join(dl, 'stray.part'));
write(path.join(dl, 'Just now', 'y.mp3'));
fs.mkdirSync(path.join(dl, 'Empty'));
const ago = (p, s) => { const t = new Date(Date.now() - s * 1000); fs.utimesSync(p, t, t); };
for (const p of ['Followed', 'Orphan', 'Leftover', 'stray.part', 'Empty', 'audiobooks']) ago(path.join(dl, p), 3600);

process.env.DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.DATA_DIR, 'settings.json'), JSON.stringify({
    setupDone: true, qbit: { enabled: true, url: 'http://127.0.0.1:' + server.address().port, mapFrom: dl, mapTo: dl }, shelves: { audioDir: shelfDir } }));
const job = (id, c, title, extra = {}) => ({ id, how: 'qbit', hash: hash(c), link: 'magnet:?xt=urn:btih:' + hash(c), kind: 'audiobook', title, author: '',
    state: 'downloading', progress: 0, bytes: 0, total: 0, owners: [], owner: { type: 'admin' }, addedToQbit: Date.now(), createdAt: Date.now(), ...extra });
// Two downloads of one torrent, from before they were joined: both give up with the real reason.
fs.writeFileSync(path.join(process.env.DATA_DIR, 'shelf.json'), JSON.stringify({ items: [], jobs: [
    job('aaaa01', 'a', 'Followed'),
    job('dddd01', 'd', 'Shared dead', { metaSince: Date.now() - 31 * 60e3 }),
    job('dddd02', 'd', 'Shared dead again', { metaSince: Date.now() - 5 * 60e3 })] }));

const jobs = await import('../src/jobs.js');
const notices = await import('../src/notices.js');
const { registerResult } = await import('../src/sources.js');
const admin = { role: 'admin' };
const byId = () => Object.fromEntries(jobs.listJobs(admin).map(j => [j.id, j]));

// ── A torrent given up: both downloads following it fail with why, neither says "lost" ──
await sleep(4000);
{
    const js = byId();
    assert.equal(js.dddd01.state, 'failed'); assert.equal(js.dddd02.state, 'failed');
    assert.match(js.dddd01.error, /Nobody is sharing/); assert.match(js.dddd02.error, /Nobody is sharing/, 'the second gets the same reason, not "qBittorrent lost this torrent"');
    console.log('one torrent given up, every download told why: ok');
}

// ── The same torrent from another search joins the download that has it ──
{
    const r1 = { title: 'Followed', author: 'X', format: 'mp3', source: 'AudiobookBay', magnet: 'magnet:?xt=urn:btih:' + hash('a') };
    const r2 = { ...r1, title: 'Followed (another post)' };
    registerResult(r1, 'audiobooks'); registerResult(r2, 'audiobooks');
    const a = await jobs.startDownload(r1.id, '', admin), b = await jobs.startDownload(r2.id, '', admin);
    assert.equal(a.id, 'aaaa01'); assert.equal(b.id, 'aaaa01', 'one download per torrent');
    await assert.rejects(Promise.resolve().then(() => jobs.retry('dddd02', admin)).then(() => jobs.retry('dddd01', admin)), /downloading already/, 'a failed one cannot be retried next to a running one');
    console.log('the same torrent joins its download: ok');
}

// ── Untracked: the orphan and the leftovers, nothing else ──
{
    const u = await jobs.checkUntracked();
    assert.equal(u.ok, true);
    assert.deepEqual(u.torrents.map(t => t.name), ['Orphan'], 'followed, failed-and-retried and brand-new torrents are not listed');
    assert.ok(u.torrents[0].bytes >= 2e6, 'counted by what it takes on disk');
    const names = u.files.map(f => f.name).sort();
    assert.deepEqual(names, ['Leftover', 'stray.part'], 'not the shelf, not a torrent\'s files, not an empty or brand-new folder');
    const n = notices.get('space');
    assert.ok(n && /1 torrent and 2 leftover files or folders take/.test(n.title), 'a notice says how much');

    await assert.rejects(jobs.removeUntracked({ path: shelfDir }), /not a leftover/, 'a shelf can never be removed from here');
    await assert.rejects(jobs.removeUntracked({ path: path.join(dl, 'Followed') }), /not a leftover/);
    await jobs.removeUntracked({ path: path.join(dl, 'Leftover') });
    assert.equal(fs.existsSync(path.join(dl, 'Leftover')), false);
    assert.equal(fs.existsSync(path.join(shelfDir, 'Author', 'Book', 'kept.mp3')), true);
    await jobs.removeUntracked({ hash: hash('b') });
    assert.ok(deleted.includes('b'), 'the orphan goes out of qBittorrent, with its files');
    await jobs.removeUntracked({ path: path.join(dl, 'stray.part') });
    assert.equal(notices.get('space'), null, 'nothing left: the notice goes');

    away = true;
    const off = await jobs.untracked();
    assert.equal(off.ok, false); assert.deepEqual(off.files, [], 'qBittorrent away: no file is called a leftover');
    away = false;
    console.log('untracked torrents and leftovers: ok');
}
server.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);

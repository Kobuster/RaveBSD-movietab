// Magnets that find no peers (jobs.js): the job says it is looking for peers, and after META_LIMIT_MS of no file list
// it fails with that reason and leaves qBittorrent. Against a stand-in qBittorrent. Run: node test/peers.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-peers-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = c => c.repeat(40);
const torrents = {
    [hash('a')]: { name: 'Fresh', progress: 0, state: 'metaDL', size: 0 },
    [hash('b')]: { name: 'Dead', progress: 0, state: 'metaDL', size: 0 },
};
const calls = [];
let prefs = null;
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
        const form = new URLSearchParams(body);
        if (url.pathname === '/api/v2/auth/login') { res.setHeader('Set-Cookie', 'SID=t'); return res.end('Ok.'); }
        if (url.pathname === '/api/v2/app/setPreferences') { prefs = JSON.parse(form.get('json')); return res.end(''); }
        if (/\/torrents\/(start|stop|delete)$/.test(url.pathname)) { const h = form.get('hashes'); calls.push(url.pathname.split('/').pop() + ':' + h[0]); if (/delete$/.test(url.pathname)) delete torrents[h]; return res.end(''); }
        if (url.pathname === '/api/v2/torrents/add') return res.end('Ok.');
        if (url.pathname !== '/api/v2/torrents/info') return res.end('');
        const t = torrents[url.searchParams.get('hashes')];
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(t ? [{ ...t, save_path: root, content_path: path.join(root, t.name) }] : []));
    });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
process.env.DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.DATA_DIR, 'settings.json'), JSON.stringify({
    setupDone: true, qbit: { enabled: true, url: 'http://127.0.0.1:' + server.address().port, mapFrom: root, mapTo: root } }));
const job = (c, title, extra = {}) => ({ id: 'job' + c, how: 'qbit', hash: hash(c), link: 'magnet:?xt=urn:btih:' + hash(c), kind: 'audiobook', title, author: '',
    state: 'downloading', progress: 0, bytes: 0, total: 0, owners: [], owner: { type: 'admin' }, addedToQbit: Date.now(), createdAt: Date.now(), ...extra });
fs.writeFileSync(path.join(process.env.DATA_DIR, 'shelf.json'), JSON.stringify({ items: [], jobs: [
    job('a', 'Fresh'), job('b', 'Dead', { metaSince: Date.now() - 31 * 60e3 }), job('c', 'Queued', { state: 'queued', how: 'qbit' })] }));

const jobs = await import('../src/jobs.js');
const admin = { role: 'admin' };
const byTitle = () => Object.fromEntries(jobs.listJobs(admin).map(j => [j.title, j]));
await sleep(4000);
const js = byTitle();
assert.equal(js.Fresh.state, 'downloading');
assert.equal(js.Fresh.wait, 'peers', 'still looking for its file list: the job says so');
assert.equal(js.Dead.state, 'failed', 'no file list in 30 minutes: given up');
assert.match(js.Dead.error, /Nobody is sharing this torrent right now/);
assert.ok(calls.includes('delete:b'), 'and taken out of qBittorrent');
assert.equal(prefs && prefs.dont_count_slow_torrents, true, 'a dead torrent does not hold qBittorrent\'s download slot');
console.log('magnets without peers: ok');
server.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);

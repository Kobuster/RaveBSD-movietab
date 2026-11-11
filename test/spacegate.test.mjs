// The space gate (jobs.js): torrents wait, stopped, until the disk has room, oldest first; one that can never fit
// fails at once. Against a stand-in qBittorrent on a spare local port. Run: node test/spacegate.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-space-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = c => c.repeat(40);
const st = fs.statfsSync(root);
const FREE = st.bavail * st.bsize;

// a: let through earlier and still needing more than the disk has free, so nothing else fits beside it.
const torrents = {
    [hash('a')]: { name: 'Big', progress: 0, state: 'downloading', size: FREE * 2, amount_left: FREE * 2 },
    [hash('b')]: { name: 'Older', progress: 0, state: 'stoppedDL', size: 1000, amount_left: 1000 },
    [hash('c')]: { name: 'Younger', progress: 0, state: 'stoppedDL', size: 500, amount_left: 500 },
    [hash('d')]: { name: 'Huge', progress: 0, state: 'stoppedDL', size: FREE * 100, amount_left: FREE * 100 },
};
const calls = [];
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
        const form = new URLSearchParams(body);
        if (url.pathname === '/api/v2/auth/login') { res.setHeader('Set-Cookie', 'SID=t'); return res.end('Ok.'); }
        if (/\/torrents\/(start|stop|delete)$/.test(url.pathname)) {
            const verb = url.pathname.split('/').pop(), h = form.get('hashes');
            calls.push(verb + ':' + h[0]);
            if (verb === 'start' && torrents[h]) torrents[h].state = 'downloading';
            if (verb === 'delete') delete torrents[h];
            return res.end('');
        }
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
const job = (c, title, age, extra = {}) => ({ id: 'job' + c, how: 'qbit', hash: hash(c), link: 'magnet:?xt=urn:btih:' + hash(c), kind: 'game', title, author: '',
    state: 'downloading', progress: 0, bytes: 0, total: 0, owners: [], owner: { type: 'admin' }, addedToQbit: Date.now(), createdAt: Date.now() - age, ...extra });
fs.writeFileSync(path.join(process.env.DATA_DIR, 'shelf.json'), JSON.stringify({ items: [], jobs: [
    job('a', 'Big', 9000, { spaceOk: true }), job('b', 'Older', 8000), job('c', 'Younger', 7000), job('d', 'Huge', 6000)] }));

const jobs = await import('../src/jobs.js');
const admin = { role: 'admin' };
const byTitle = () => Object.fromEntries(jobs.listJobs(admin).map(j => [j.title, j]));
await sleep(4500);
let js = byTitle();
assert.equal(js.Older.wait, 'space', 'no room yet: the older one waits');
assert.equal(js.Younger.wait, 'space', 'the younger one waits behind it, though it is smaller');
assert.equal(js.Older.waitNeed, 1000);
assert.ok(!calls.some(c => /^start/.test(c)), 'nothing was started: ' + calls);
assert.equal(js.Huge.state, 'failed', 'one that can never fit fails at once');
assert.match(js.Huge.error, /Too big for this server/);
assert.ok(calls.includes('delete:d'), 'and is taken out of qBittorrent');
console.log('torrents wait for space, oldest first: ok');

// The big one has written what it needed (its space is taken already): the others fit now, in order.
torrents[hash('a')].amount_left = 0;
await sleep(3500);
js = byTitle();
assert.deepEqual(calls.filter(c => /^start/.test(c)), ['start:b', 'start:c'], 'started oldest first');
assert.equal(js.Older.wait, ''); assert.equal(js.Younger.wait, '');
console.log('waiting torrents start once there is room: ok');

server.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);

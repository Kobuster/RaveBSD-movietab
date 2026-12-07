// A magnet pasted into the search box: one result instead of a search, filed under the tab it was pasted in, and a
// magnet without a name takes the torrent's own name once qBittorrent knows it. Run: node test/pasted.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-pasted-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const H = 'ab'.repeat(20);

// A stand-in qBittorrent: the torrent has its metadata and its real name, and is still downloading.
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    req.resume();
    req.on('end', () => {
        if (url.pathname === '/api/v2/auth/login') { res.setHeader('Set-Cookie', 'SID=t'); return res.end('Ok.'); }
        if (url.pathname !== '/api/v2/torrents/info') return res.end('');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(url.searchParams.get('hashes') === H ? [{ name: 'Beneath.a.Steel.Sky.1994.GOG', progress: 0.2, state: 'downloading', size: 1000, amount_left: 800, save_path: root }] : []));
    });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));

process.env.DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.DATA_DIR, 'settings.json'), JSON.stringify({
    setupDone: true, qbit: { enabled: true, url: 'http://127.0.0.1:' + server.address().port, mapFrom: root, mapTo: root } }));
fs.writeFileSync(path.join(process.env.DATA_DIR, 'shelf.json'), JSON.stringify({ items: [], jobs: [
    { id: 'jobu', how: 'qbit', hash: H, link: 'magnet:?xt=urn:btih:' + H, kind: 'game', title: 'Unnamed torrent', untitled: true, author: '', state: 'downloading',
      progress: 0, bytes: 0, total: 0, owners: [], owner: { type: 'admin' }, addedToQbit: Date.now(), createdAt: Date.now(), spaceOk: true }] }));

const sources = await import('../src/sources.js');
const jobs = await import('../src/jobs.js');
sources.setResultDecorator(jobs.decorateResult);

// ── Reading a pasted magnet ──────────────────────────────────────────────────
{
    const m = 'magnet:?xt=urn:btih:' + 'C'.repeat(40) + '&dn=Night.of.the.Living.Dead.1968.1080p.BluRay.mkv&xl=734003200&tr=udp%3A%2F%2Ftracker.example%3A1337';
    const r = sources.pastedMagnet(m, 'movies');
    assert.equal(r.title, 'Night of the Living Dead'); assert.equal(r.year, '1968');
    assert.equal(r.release, 'Night.of.the.Living.Dead.1968.1080p.BluRay.mkv', 'the full name is kept');
    assert.equal(r.infoHash, 'c'.repeat(40)); assert.equal(r.filesize, 734003200); assert.equal(r.format, 'mkv');
    assert.equal(r.magnet, m, 'the magnet goes to qBittorrent as pasted, trackers and all');
    assert.equal(r.untitled, undefined);
    const b32 = sources.pastedMagnet('magnet:?xt=urn:btih:MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U', 'games');
    assert.equal(b32.infoHash, Buffer.from('abcdefghijklmnopqrst').toString('hex'), 'base32 hashes become hex');
    assert.equal(b32.title, 'Unnamed torrent'); assert.equal(b32.untitled, true);
    assert.equal(sources.pastedMagnet('frostpunk', 'games'), null, 'ordinary words are searched as before');
    assert.equal(sources.pastedMagnet('magnet:?dn=no-hash-here', 'games'), null, 'a magnet without a usable hash is not one');
    console.log('reading pasted magnets: ok');
}

// ── Through the search: one result, no libraries asked, under the tab it was pasted in ─
{
    const long = 'magnet:?xt=urn:btih:' + 'd'.repeat(40) + '&dn=Cairn.Deluxe.Edition-FitGirl' + '&tr=udp%3A%2F%2Ftracker' + 'x'.repeat(400) + '.example%3A80';
    const t0 = Date.now();
    const raw = await (await sources.default.fetch(new Request('http://x/search/all?stream=1&mode=games&q=' + encodeURIComponent(long)), {}, { waitUntil() {} })).text();
    const events = raw.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    assert.ok(Date.now() - t0 < 2000, 'answered at once, nothing searched');
    assert.deepEqual(events[0].sources, ['pasted']);
    const fin = events.find(e => e.final).final;
    assert.equal(fin.results.length, 1);
    const r = fin.results[0];
    assert.equal(r.title, 'Cairn Deluxe Edition-FitGirl', 'read like a plugin release name'); assert.equal(r.linkType, 'magnet'); assert.equal(r.kind, 'game', 'filed under the tab it was pasted in');
    assert.equal(r.magnet, long, 'a long magnet is not cut (its trackers stay)');
    assert.match(r.fileAs, /^Cairn Deluxe Edition-FitGirl\/$/);
    console.log('a pasted magnet as the one result: ok');
}

// ── A magnet without a name takes the torrent's own name ─────────────────────
{
    await sleep(4000); // one round of the torrent watcher
    const j = jobs.listJobs({ role: 'admin' }).find(x => x.id === 'jobu');
    assert.equal(j.title, 'Beneath a Steel Sky');
    console.log('an unnamed magnet is named once qBittorrent knows the torrent: ok');
}

server.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);

// A plugin that fails while the quick libraries are still answering no longer stops RaveBSD; a site that cannot be
// reached is named as the reason (not the IndexError that follows); plugins written for older qBittorrent load;
// a source failing search after search gets a notice, which goes once it answers.
// Run: node test/survive.test.mjs. No network: a stand-in fetch and local plugins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-survive-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.SCRAPERS_DIR = path.join(root, 'mine');
fs.mkdirSync(path.join(process.env.SCRAPERS_DIR, 'qbt'), { recursive: true });
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
const plugin = (name, body) => fs.writeFileSync(path.join(process.env.SCRAPERS_DIR, 'qbt', name + '.py'), body);
// Fails at once, the way TorrentGalaxy's plugin did: the page is empty, so findall(...)[0] has nothing.
plugin('broken', 'import re\nclass broken(object):\n    name = "Broken"\n    url = "https://b.example"\n    supported_categories = {"all": "0", "books": "b"}\n    def search(self, what, cat="all"):\n        re.findall("x", "")[0]\n');
// What qBittorrent's retrieve_url does with a site whose name does not resolve: it logs and hands back "".
plugin('gone', 'import re\nfrom helpers import retrieve_url\nclass gone(object):\n    name = "Gone"\n    url = "https://gone.invalid"\n    supported_categories = {"all": "0", "books": "b"}\n    def search(self, what, cat="all"):\n        page = retrieve_url("https://gone.invalid/torrents.php?search=" + what)\n        re.findall("x", page)[0]\n');
// Written for an older qBittorrent: imports `headers`, which helpers 1.61 calls `_headers`.
plugin('oldstyle', 'from helpers import headers\nclass oldstyle(object):\n    name = "Old style"\n    url = "https://o.example"\n    supported_categories = {"all": "0", "books": "b"}\n    def search(self, what, cat="all"):\n        assert "User-Agent" in headers\n');

// Every library request takes 2 s and finds nothing, so the plugin fails long before the quick libraries answer.
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { await new Promise(r => setTimeout(r, 2000)); return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }); };
let unhandled = 0;
process.on('unhandledRejection', () => { unhandled++; });

const sources = await import('../src/sources.js');
const notices = await import('../src/notices.js');
const { lastError } = await import('../src/qbtplugins.js');
const { scraperProblems } = await import('../src/scrapers.js');

// ── The failing plugin: the stream ends with its final line, the process lives on ──
{
    const search = async () => {
        const raw = await (await sources.default.fetch(new Request('http://x/search/all?q=hume+dialogues&mode=audiobooks&stream=1&sources=librivox,qbtbroken,qbtgone'), {}, { waitUntil() {} })).text();
        return raw.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    };
    const ev = await search();
    assert.ok(ev.some(e => e.final), 'the search finished with its final line');
    const done = Object.fromEntries(ev.filter(e => e.done).map(e => [e.done, e]));
    assert.equal(done.qbtbroken.status, 'error');
    assert.match(done.qbtbroken.error, /IndexError/, 'a plugin that crashed on its own says so');
    assert.match(done.qbtgone.error, /^could not reach gone\.invalid: /, 'the unreachable site is the reason, not the IndexError after it');
    assert.equal(unhandled, 0, 'no failure was left unhandled');
    assert.equal(notices.get('source:qbtbroken'), null, 'one failure is no notice yet');

    // ── Failing search after search: a notice with the last reason; answering again clears it ──
    await search(); await search();
    const n = notices.get('source:qbtgone');
    assert.ok(n, 'three failures in a row give a notice');
    assert.equal(n.kind, 'source'); assert.equal(n.streak, 3); assert.match(n.text, /could not reach gone\.invalid/);
    sources.noteOutcome('qbtgone', false);
    assert.equal(notices.get('source:qbtgone'), null, 'it answered: the notice goes');
}

// ── Reasons from qBittorrent's log lines ──
{
    const log = "Retrieve URL error. Reason: '[Errno -2] Name or service not known'. URL: 'https://torrentgalaxy.to/torrents.php?search=dune'.\nTraceback (most recent call last):\n  File \"x.py\", line 118, in search\nIndexError: list index out of range";
    assert.equal(lastError(log), 'could not reach torrentgalaxy.to: its address does not resolve (the site may be gone, or have moved)');
    assert.equal(lastError("Retrieve URL error. Reason: 'timed out'. URL: 'https://a.example/x'."), 'could not reach a.example: it did not answer in time');
    assert.equal(lastError("Retrieve URL error. Reason: '<none>'. URL: 'https://api.c.example/x'."), 'could not reach api.c.example: it gave no reason (often a site that is down)');
    assert.equal(lastError('Traceback\n  File "x"\nKeyError: \'seeders\''), "KeyError: 'seeders'", 'other errors stay as they were');
}

// ── An older plugin loads: nothing about it in the problems list ──
assert.ok(!scraperProblems().some(p => /oldstyle/.test(p.file)), 'a plugin importing `headers` loads');

// ── Notices: dismissed stays dismissed while set again; a changed key shows it again; errors go when dismissed ──
{
    notices.set('space', { kind: 'space', title: 'a', key: 'h1' });
    notices.dismiss('space');
    notices.set('space', { kind: 'space', title: 'a again', key: 'h1' });
    assert.equal(notices.active().some(x => x.id === 'space'), false, 'same things: stays dismissed');
    notices.set('space', { kind: 'space', title: 'b', key: 'h1|h2' });
    assert.equal(notices.active().some(x => x.id === 'space'), true, 'something new: shows again');
    const e = new Error('boom'); e.stack = 'Error: boom\n    at f (file:///app/src/qbtplugins.js:213:56)';
    notices.problem(e, true); notices.problem(e, true);
    const c = notices.get('crash');
    assert.equal(c.count, 2); assert.match(c.text, /boom \(in qbtplugins\.js:213\)/);
    notices.dismiss('crash');
    assert.equal(notices.get('crash'), null, 'an error notice goes when dismissed');
    // It is on disk, for the start after a crash.
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'notices.json'), 'utf8'));
    assert.ok(saved.list.some(x => x.id === 'space'));
}

globalThis.fetch = realFetch;
console.log('survive: ok');
process.exit(0);

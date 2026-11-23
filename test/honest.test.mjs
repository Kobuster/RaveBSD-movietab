// Sources that fail say why (never "nothing found"), requests try again, AudiobookBay's posts are read robustly,
// Internet Archive searches titles, and unrelated or always-aside results go to "Other results".
// Run: node test/honest.test.mjs. No network: local servers and a stand-in fetch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-honest-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.SCRAPERS_DIR = path.join(root, 'mine');
fs.mkdirSync(process.env.SCRAPERS_DIR, { recursive: true });
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });

const sources = await import('../src/sources.js');
const { fetchText, fetchJson, SourceError, abbSearchPage, parseAbbPost, iaQuery } = sources;
const mk = handler => new Promise(r => { const sv = http.createServer(handler); sv.listen(0, '127.0.0.1', () => r(sv)); });
const at = sv => `http://127.0.0.1:${sv.address().port}`;

// ── fetchText: tries again on what may pass, stops on a refusal, says why ────
{
    let n = 0;
    const flaky = await mk((q, s) => { n++; if (n < 3) { s.writeHead(503); return s.end('busy'); } s.end('fine'); });
    const r = await fetchText(at(flaky) + '/x', { ms: 1000, budget: 8000 });
    assert.equal(r.text, 'fine'); assert.equal(n, 3, 'two 503s, then the answer');

    let m = 0;
    const refuses = await mk((q, s) => { m++; s.writeHead(403); s.end('no'); });
    await assert.rejects(fetchText(at(refuses) + '/x', { ms: 1000, budget: 8000 }), e => e instanceof SourceError && /answered 403/.test(e.message));
    assert.equal(m, 1, 'a refusal is final');

    let k = 0;
    const wrongPage = await mk((q, s) => { k++; s.end(k < 2 ? '<html>homepage</html>' : '<html>results</html>'); });
    const w = await fetchText(at(wrongPage) + '/x', { ms: 1000, budget: 8000, check: t => t.includes('results') || 'sent its homepage' });
    assert.equal(w.text, '<html>results</html>', 'the wrong page is asked for again');
    await assert.rejects(fetchText(at(wrongPage) + '/x', { ms: 500, budget: 4000, check: () => 'sent its homepage' }),
        e => /sent its homepage \(3 tries\)/.test(e.message), 'the reason of the last try is kept');

    const silent = await mk(() => { /* never answers */ });
    const t0 = Date.now();
    await assert.rejects(fetchText(at(silent) + '/x', { ms: 300, budget: 1500 }), e => /no answer in/.test(e.message));
    assert.ok(Date.now() - t0 < 3000, 'the budget holds');

    const notJson = await mk((q, s) => s.end('<title>Just a moment...</title>'));
    await assert.rejects(fetchJson(at(notJson) + '/x', { ms: 500, budget: 2000 }), e => /instead of data/.test(e.message));
    [flaky, refuses, wrongPage, silent, notJson].forEach(sv => { sv.closeAllConnections(); sv.close(); });
    console.log('fetchText: ok');
}

// ── AudiobookBay pages ───────────────────────────────────────────────────────
{
    const res = url => ({ url });
    assert.equal(abbSearchPage('<h1 class="archiveTitle">Results</h1><div class="post">', res('https://audiobookbay.lu/?s=x')), true);
    assert.match(abbSearchPage('<div class="post">a</div><div class="post">b</div>', res('https://audiobookbay.lu/')), /homepage/, 'the homepage is a failure');
    assert.match(abbSearchPage('<div class="post">a</div>', res('https://audiobookbay.lu/?s=x')), /homepage/, 'post list without the search heading too');
    assert.equal(abbSearchPage('<p>Nothing found</p>', res('https://audiobookbay.lu/?s=x')), true, 'a real empty answer');
    assert.match(abbSearchPage('<html>odd</html>', res('https://audiobookbay.lu/?s=x')), /not a search answer/);

    const hash = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
    // The layout the parser knew before, and variants: attributes on cells, no colon, a <th> label.
    const classic = `<tr><td>Info Hash:</td><td>${hash}</td></tr><tr><td>Tracker:</td><td>udp://t.example:80/announce</td></tr>
        <span class="format">M4B</span><tr><td>Combined File Size:</td><td><span>432.1</span> MBs</td></tr>
        <span class="author">Adam Nevill</span><span class="narrator">Some Reader</span><span class="bitrate">64 Kbps</span><span class="is_abridged">Unabridged</span>`;
    const p = parseAbbPost(classic, 'No One Gets Out Alive');
    assert.equal(p.infoHash, hash.toLowerCase());
    assert.match(p.magnet, /^magnet:\?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01&dn=No%20One%20Gets%20Out%20Alive&tr=udp/);
    assert.equal(p.format, 'm4b'); assert.equal(p.filesize, 432.1e6);
    assert.equal(p.author, 'Adam Nevill'); assert.equal(p.narrator, 'Some Reader'); assert.equal(p.bitrate, '64 Kbps'); assert.equal(p.abridged, false);
    const variant = `<tr><th>Info Hash</th><td class="mono" style="x">  ${hash}  </td></tr><tr><td>Announce URL:</td><td class="u">http://a.example/announce</td></tr>`;
    const v = parseAbbPost(variant, 'X');
    assert.equal(v.infoHash, hash.toLowerCase(), 'cells with attributes, a <th> label without colon');
    assert.match(v.magnet, /tr=http%3A%2F%2Fa\.example%2Fannounce/);
    assert.equal(parseAbbPost('<p>Info Hash: (see the torrent)</p>', 'X'), null, 'no hash: null, not a broken magnet');
    console.log('AudiobookBay pages: ok');
}

// ── Internet Archive: every word in the title or creator ─────────────────────
{
    assert.equal(iaQuery('Critique of Judgement'), '(title:critique OR creator:critique) AND (title:judgement OR creator:judgement)');
    assert.equal(iaQuery('no one gets out alive'), '(title:no OR creator:no) AND (title:one OR creator:one) AND (title:gets OR creator:gets) AND (title:out OR creator:out) AND (title:alive OR creator:alive)');
    assert.equal(iaQuery('"Dune" (1965) [Herbert]!'), '(title:dune OR creator:dune) AND (title:1965 OR creator:1965) AND (title:herbert OR creator:herbert)', 'no query syntax gets through');
    assert.equal(iaQuery('the'), '(title:the OR creator:the)', 'only small words: they are kept');
    const { titleQuery } = await import('../src/scrapers/archive-films.js');
    assert.equal(titleQuery('Night of the Living Dead'), '(title:night OR creator:night) AND (title:living OR creator:living) AND (title:dead OR creator:dead)');
    console.log('Internet Archive query: ok');
}

// ── The merged search: failures with reasons, "Other results", one torrent once ─
{
    const write = (name, body) => fs.writeFileSync(path.join(process.env.SCRAPERS_DIR, name), body);
    const H = 'c'.repeat(40);
    write('good.js', `export default { id: 'goodfilms', name: 'Good', kinds: ['movies'],
        async search() { return [
            { title: 'Nosferatu', year: 1922, directUrl: 'https://f.example/n.mp4' },
            { title: 'Sherlock Holmes Collection', directUrl: 'https://f.example/s.mp4' },
            { title: 'Nosferatu 1922 remux', magnet: 'magnet:?xt=urn:btih:${H}', infoHash: '${H}' },
        ]; } };`);
    write('twin.js', `export default { id: 'twinfilms', name: 'Twin', kinds: ['movies'],
        async search() { return [{ title: 'Nosferatu (1922) another name', magnet: 'magnet:?xt=urn:btih:${H}', infoHash: '${H}' }]; } };`);
    write('loose.js', `export default { id: 'loosefilms', name: 'Loose', kinds: ['movies'], aside: true,
        async search() { return [{ title: 'Nosferatu', directUrl: 'https://l.example/n.mp4' }]; } };`);
    write('broke.js', `export default { id: 'brokefilms', name: 'Broke', kinds: ['movies'],
        async search() { throw new Error('films.example: sent its homepage instead (3 tries)'); } };`);
    const jobs = await import('../src/jobs.js');
    sources.setResultDecorator(jobs.decorateResult);
    sources.setSourcesOff(['iafilms', 'commonsfilms', 'locfilms']);
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    const raw = await (await sources.default.fetch(new Request('http://x/search/all?q=nosferatu&mode=movies&stream=1'), {}, ctx)).text();
    const lines = raw.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const broke = lines.find(l => l.done === 'brokefilms');
    assert.equal(broke.status, 'error', 'a failing source is a failure');
    assert.match(broke.error, /sent its homepage/, 'with its reason, for the page');
    const fin = lines.find(l => l.final).final.results;
    const main = fin.filter(r => !r.aside), side = fin.filter(r => r.aside);
    assert.ok(main.length && main.every(r => /nosferatu/i.test(r.title)), 'the main list holds matches only');
    assert.equal(fin.indexOf(main[main.length - 1]) < fin.indexOf(side[0]), true, 'Other results come after the main list');
    assert.ok(side.some(r => r.title === 'Sherlock Holmes Collection' && r.aside === 'unrelated'), 'an unrelated result goes to Other results');
    assert.ok(side.some(r => r.source === 'Loose' && r.aside === 'source'), 'an aside source goes there even when it matches');
    assert.equal(fin.filter(r => r.infoHash === H).length, 1, 'the same torrent from two plugins shows once');
    // Nothing matches: no fallback into the main list.
    const none = await (await sources.default.fetch(new Request('http://x/search/all?q=metropolis&mode=movies'), {}, ctx)).json();
    assert.ok(none.results.every(r => r.aside), 'nothing related: every result stays in Other results');
    console.log('merged search, Other results: ok');
}

// ── AudiobookBay through the merged search and a download (stand-in fetch) ───
{
    const realFetch = globalThis.fetch;
    let searchCalls = 0, postCalls = 0, postMode = 'homepage';
    const HASH = 'abcdef0123456789abcdef0123456789abcdef01';
    globalThis.fetch = async (url, init) => {
        const u = new URL(String(url));
        if (u.host !== 'audiobookbay.lu') return realFetch(url, init);
        const page = (html, at = String(url)) => { const r = new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }); Object.defineProperty(r, 'url', { value: at }); return r; };
        if (u.searchParams.get('s')) {
            searchCalls++;
            // First the homepage (as the site does for a suspected bot), then the real answer.
            if (searchCalls === 1) return page('<div class="post">x</div><div class="post">y</div>', 'https://audiobookbay.lu/');
            return page(`<h1 class="archiveTitle">Search</h1><div class="post"><div class="postTitle"><h2><a href="/abss/no-one-gets-out-alive/">No One Gets Out Alive - Adam Nevill</a></h2></div></div>`);
        }
        postCalls++;
        if (postMode === 'homepage') return page('<div class="post">a</div><div class="post">b</div><div class="post">c</div><div class="post">d</div>', 'https://audiobookbay.lu/');
        return page(`<tr><td>Info Hash:</td><td>${HASH}</td></tr><span class="format">M4B</span><tr><td>Combined File Size:</td><td><span>300</span> MBs</td></tr><span class="narrator">R. Reader</span>`);
    };
    sources.setSourcesOff(['archive', 'librivox', 'audiobooksbee', 'mobilism']);
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    const raw = await (await sources.default.fetch(new Request('http://x/search/all?q=no+one+gets+out+alive&mode=audiobooks&stream=1'), {}, ctx)).text();
    const evs = raw.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const fin = evs.find(l => l.final).final.results;
    assert.equal(searchCalls, 2, 'the homepage answer was asked again');
    const r = fin.find(x => x.source === 'AudiobookBay');
    assert.ok(r && !r.aside, 'the AudiobookBay result is a real match');
    assert.ok(!evs[0].sources.includes('libgen'), 'LibGen is not asked in the Audiobooks tab');

    // The post answers with the homepage every time: the lookup says so, and so does a download.
    const bad = await (await sources.default.fetch(new Request('http://x/resolve?id=' + r.id), {}, ctx)).json();
    assert.match(bad.error, /AudiobookBay: audiobookbay\.lu: sent its homepage instead .*\(3 tries\)/, 'the reason, not a silent nothing');
    assert.equal(postCalls, 3, 'three tries');
    const jobs = await import('../src/jobs.js');
    await assert.rejects(jobs.startDownload(r.id, 'c', { role: 'admin' }), e => /Could not get the file link: AudiobookBay: .*homepage/.test(e.message));

    // Now the post reads: magnet, and the format, size and narrator the result lacked come back with it.
    postMode = 'post';
    const good = await (await sources.default.fetch(new Request('http://x/resolve?id=' + r.id), {}, ctx)).json();
    assert.equal(good.error, '');
    assert.equal(good.infoHash, HASH);
    assert.equal(good.format, 'm4b');
    assert.equal(good.filesize, 300e6);
    assert.equal(good.narrator, 'R. Reader');
    globalThis.fetch = realFetch;
    console.log('AudiobookBay search and post: ok');
}

fs.rmSync(root, { recursive: true, force: true });
console.log('All honest-source tests passed.');
process.exit(0);

// RaveBSD search core. Runs on plain Node and is called by src/server.js.
//
// What is in this file, top to bottom:
//   helpers         fetch with a timeout, mirror ranking, result scoring
//   sources         one section each (LibGen, Anna's Archive, ...) with a searchX() and often a resolveX()
//   merge and rank  combines every source's results into one list
//   runFullSearch   runs all sources at once and reports progress
//   router          the HTTP routes (the default export)
//
// HTTP routes:
//   /search/<source>?q=&mode=ebooks|audiobooks   one source
//   /search/all?q=&mode=...                      every source, merged and ranked (stream=1 for live progress)
//   /api/v1/search                               same as /search/all, with an optional X-API-Key
//   /resolve?id=                                 find the direct download link for one result
//   /dl/zlib?id=&hash=                           redirect to a Z-Library file (counts toward the account's daily limit)
//   /torrent?id=                                 the .torrent file for a resolved magnet result, from public torrent caches
//
// Adding a source:
//   1. Write searchX(query, mode) that returns an array of results. Use fetchText()/fetchJson() for requests:
//      they try again when a site is slow, drops the connection or sends a bot check. Return [] only when the site
//      answered and found nothing; when it failed, throw (SourceError) with a short reason. The page shows that
//      reason and the log keeps it, so a broken site is never mistaken for "nothing found".
//   2. A result has: title, author, year, format, filesize (bytes), language, source (display name),
//      downloadUrl, coverUrl. Optional: directUrl (a real file link), pageUrl (the source's own page, when
//      downloadUrl is the file itself), magnet, infoHash, md5.
//   3. If the real file link needs another request, add a case to resolveOne() so the page can fetch it later.
//   4. Add it to runFullSearch() and its meta counts, to LIBRARIES in src/server.js (name and which searches it
//      answers), to LIBS in public/js/search.js (loading bar label) and SRC_INFO in public/js/settings.js.
//      If its file links come later, add its display name to RESOLVABLE. Add a test for any parsing you wrote.
// Search results never leave this server as links to fetch: downloads go by result id (src/jobs.js).
//
// Simpler for most new sources: a drop-in scraper file (src/scrapers.js, src/scrapers/development-aide.md). It needs
// none of the steps above and is the only way to add movie sources.

import { browserGet, browserFetch, browserAvailable, verifyWindowOpen } from './browser.js';
import { slumOrder } from './slum.js';
import { refreshScrapers, scrapersFor, getScraper } from './scrapers.js';
import { LONG_MS, parseRelease, formatOf } from './qbtplugins.js';
import { modeFrom } from './kinds.js';
import { storedTorrent, hexHash } from './torrentfile.js';
import * as notices from './notices.js';
import { refusesExit, findExit, exitWords, canRotate } from './rotate.js';

const CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    // X-API-Key is a non-simple header, so cross-origin callers need it allowed for the preflight.
    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
    'Content-Type':                 'application/json',
    // nosniff blocks a JSON response ever being reinterpreted as HTML/script.
    // no-referrer keeps query text out of any Referer header.
    'X-Content-Type-Options':       'nosniff',
    'Referrer-Policy':              'no-referrer',
};

// ── API key ─────────────────────────────────────────────────────────────────
// Constant-time compare for the optional API key.
function timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

// Optional. When API_KEY is set, /api/v1/search requires it as X-API-Key.
const apiKeyOk = (request, env) => !env.API_KEY || timingSafeEqual(request.headers.get('X-API-Key') || '', env.API_KEY);

// Cover images and links scraped from other sites are only used if they are http(s) URLs.
// Otherwise a listing could point a cover at an attacker's host and track the person searching.
function isHttpUrl(u) {
    return typeof u === 'string' && /^https?:\/\//i.test(u);
}

// Mirror lists. Domains change often, so these are fixed lists that rankMirrors() reorders by health.
// Last checked 2026-10-02: every LibGen mirror answered. annas-archive.li is a parked page and the other
// Anna's mirrors show a bot check (see searchAnnas).
const LIBGEN_MIRRORS = ['https://libgen.li', 'https://libgen.bz', 'https://libgen.gl', 'https://libgen.la', 'https://libgen.vg'];
const ANNAS_MIRRORS  = ['https://annas-archive.gl', 'https://annas-archive.pk', 'https://annas-archive.gd'];

// Remembers how each host has been doing: a running average of its response time, and when it last failed.
// Nothing is ever switched off: a host that just failed is only tried after the others, and the next search asks
// it again (a mirror that failed once is often fine a moment later).
const hostHealth = new Map(); // host -> { avgMs, failedAt, lastFailure }
const RECENT_FAIL_MS = 5 * 60 * 1000;
function noteHost(host, ok, ms, reason) {
    const h = hostHealth.get(host) || { avgMs: null, failedAt: 0 };
    if (ok) { h.failedAt = 0; h.avgMs = h.avgMs == null ? ms : h.avgMs * 0.7 + ms * 0.3; }
    else { h.failedAt = Date.now(); if (reason) h.lastFailure = reason; } // shown by mirrorDebug()
    hostHealth.set(host, h);
}

// Takes a mirror list and returns it best first: hosts that failed in the last few minutes go last (never out),
// hosts with known fast responses go first, and ties keep the list order.
export function rankMirrors(staticList, health, now = Date.now()) {
    const recent = h => !!(h && h.failedAt && now - h.failedAt < RECENT_FAIL_MS);
    const all = staticList.map((u, i) => ({ host: u.replace(/^https:\/\//, ''), i }));
    all.sort((a, b) => {
        const ha = health.get(a.host) || {}, hb = health.get(b.host) || {};
        if (recent(ha) !== recent(hb)) return recent(ha) ? 1 : -1;
        const la = ha.avgMs, lb = hb.avgMs;
        if ((la == null) !== (lb == null)) return la == null ? 1 : -1;
        if (la != null && la !== lb) return la - lb;
        return a.i - b.i;
    });
    return all.map(({ host }) => 'https://' + host);
}

// SLUM's live status sets the starting order (working mirrors first), then this server's own experience
// with each host (failures, speed) has the last word.
async function orderedMirrors(service, staticList) {
    return rankMirrors(slumOrder(service, staticList), hostHealth);
}

// Asks mirrors for the same page, `hedge` at a time, best first, and returns the first good response.
// validate(text) returns true (good), 'challenged' (a bot check page, not an outage) or false.
// Slower requests are not cancelled, they just time out. Resolves { mirror, text }, or
// { mirror: null, challengedAll } when none worked.
export function fetchFirstValid(mirrors, buildUrl, validate, { ms = 7000, hedge = 2, headers = {} } = {}) {
    const attempt = async m => {
        const t0 = Date.now(), host = m.replace(/^https:\/\//, '');
        try {
            const res = await get(buildUrl(m), ms, headers);
            const text = await res.text();
            const v = validate(text, res);
            if (v === true) noteHost(host, true, Date.now() - t0);
            else if (v !== 'challenged') noteHost(host, false, 0, `HTTP ${res.status}, ${text.length} bytes: ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
            return { v, text };
        } catch (e) { noteHost(host, false, 0, `${e && e.name || 'error'} after ${Date.now() - t0}ms: ${String(e && e.message || e).slice(0, 80)}`); return { v: false }; }
    };
    return new Promise(resolve => {
        let next = 0, active = 0, tried = 0, challenged = 0, done = false;
        const launch = () => {
            if (next >= mirrors.length) return false;
            const m = mirrors[next++];
            active++; tried++;
            attempt(m).then(r => {
                active--;
                if (done) return;
                if (r.v === true) { done = true; return resolve({ mirror: m, text: r.text }); }
                if (r.v === 'challenged') challenged++;
                if (!launch() && active === 0) { done = true; resolve({ mirror: null, challengedAll: tried > 0 && challenged === tried }); }
            });
            return true;
        };
        if (!mirrors.length) return resolve({ mirror: null, challengedAll: false });
        for (let i = 0; i < hedge && launch(); i++);
    });
}

export function mirrorDebug() {
    return { health: Object.fromEntries(hostHealth) };
}

const FORMAT_SCORE = {
    epub: 40, mobi: 30, fb2: 25, azw3: 25,
    djvu: 15, pdf: 10, cbz: 5, cbr: 5,
    doc: 2, docx: 2, txt: 1,
    m4b: 35, mp3: 20, m4a: 20, flac: 15, aac: 15,
    // Movies: formats most players open first.
    mp4: 30, mkv: 28, m4v: 22, webm: 20, ogv: 10, avi: 10, mov: 8, mpeg: 8, mpg: 8,
};

// ── Helpers ────────────────────────────────────────────────────────────────

const ok  = d    => new Response(JSON.stringify(d), { headers: CORS });
const err = (m,s)=> new Response(JSON.stringify({ error: m, results: [] }), { status: s||500, headers: CORS });

// Browser User-Agent by default, because many sources refuse unknown ones. USER_AGENT_MODE=rave (or the
// setting on the Backend page) switches every request to an honest RaveBSD identifier.
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
export const RAVE_UA = 'RaveBSD/2.0 (+https://github.com/IdleEndeavor/RaveBSD)';
let uaMode = 'browser';
export const setUserAgentMode = m => { uaMode = m === 'rave' ? 'rave' : 'browser'; };
export const currentUA = () => (uaMode === 'rave' ? RAVE_UA : BROWSER_UA);

// Per-source access the user supplies in settings or env: { annas: {cookie, ua, mirror},
// zlib: {email, password, domain}, mobilism: {username, password} }. Only ever sent to that source.
export const creds = {};
export const setCreds = c => { for (const k of Object.keys(creds)) delete creds[k]; Object.assign(creds, c || {}); };

export async function get(url, ms = 7000, extra = {}, init = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
        const r = await fetch(url, {
            signal: ctrl.signal,
            headers: {
                'User-Agent': currentUA(),
                'Accept': 'text/html,application/xhtml+xml,*/*;q=0.9',
                'Accept-Language': 'en-US,en;q=0.5',
                ...extra,
            },
            ...init,
        });
        // Keep the timer running while the body is read. Clearing it at the headers let a mirror that sends
        // its body slowly hang text()/json() forever.
        ['text', 'json', 'arrayBuffer'].forEach(m => {
            const orig = r[m].bind(r);
            r[m] = () => orig().finally(() => clearTimeout(t));
        });
        return r;
    } catch(e) { clearTimeout(t); throw e; }
}

// ── Requests that try again ─────────────────────────────────────────────────
// A source failing is reported with a reason, never as "nothing found" (see runFullSearch and the page).
export class SourceError extends Error {}
const hostOf = u => { try { return new URL(u).host; } catch (e) { return 'the site'; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const whyFailed = (e, ms) => (e && (e.name === 'AbortError' || /aborted/i.test(e.message))) ? `no answer in ${Math.round(ms / 1000)} s`
    : `could not be reached (${(e && e.cause && e.cause.code) || (e && e.message) || 'network error'})`;

// One request that is tried again when the failure may pass: no answer in time, a dropped connection, a server
// error (5xx) or 429, or a page check() says is the wrong one (a bot check, a homepage instead of results). Each
// try gets more time than the last, all of them together stay within budget. A refusal (403, 404...) is final.
// check(text, res): true when the page is the one asked for (an answer with no results counts), else a short
// reason. accept(res): which statuses are an answer (default: 2xx). Resolves { text, res }, or throws SourceError
// with the reason ("audiobookbay.lu: no answer in 9 s (3 tries)").
export async function fetchText(url, { ms = 8000, budget = 25000, tries = 3, headers = {}, init = {}, check = () => true, accept = res => res.ok } = {}) {
    const end = Date.now() + budget;
    let reason = '', n = 0;
    while (n < tries) {
        const left = end - Date.now();
        if (left < 1000) break;
        const t = Math.min(left, Math.round(ms * (1 + 0.5 * n)));
        n++;
        try {
            const res = await get(url, t, headers, init);
            const text = await res.text();
            if (res.status === 429 || res.status >= 500) reason = `answered ${res.status}`;
            else if (!accept(res)) throw new SourceError(`${hostOf(url)} answered ${res.status}`);
            else {
                const v = check(text, res);
                if (v === true) return { text, res };
                reason = typeof v === 'string' && v ? v : 'sent a page that was not recognised';
            }
        } catch (e) {
            if (e instanceof SourceError) throw e;
            reason = whyFailed(e, t);
        }
        if (n < tries) await sleep(Math.min(600 * n, Math.max(0, end - Date.now() - 1000)));
    }
    throw new SourceError(`${hostOf(url)}: ${reason || 'did not answer in time'}${n > 1 ? ` (${n} tries)` : ''}`);
}
// fetchText for JSON APIs: a page that is not JSON (a bot check, an error page) counts as the wrong page.
export async function fetchJson(url, opts = {}) {
    let data;
    const check = (t, res) => { try { data = JSON.parse(t); } catch (e) { return 'sent a page instead of data (a bot check or an error page)'; } return opts.check ? opts.check(data, res) : true; };
    await fetchText(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) }, check });
    return data;
}

// Resolves to fallback if p hasn't settled in ms, so one slow source drops
// out of a merged result instead of holding up the rest.
export const withDeadline = (p, ms, fallback) =>
    Promise.race([p, new Promise(r => setTimeout(() => r(fallback), ms))]);


function strip(s) {
    return (s || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g,  '&')
        .replace(/&lt;/g,   '<')
        .replace(/&gt;/g,   '>')
        .replace(/&#39;/g,  "'")
        .replace(/&quot;/g, '"')
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
        .replace(/\s+/g, ' ')
        .trim();
}

// Turns a number and unit (KB, MB, GB, or k, m, g) into bytes. LibGen, Anna's and AudiobookBay each write
// the unit a little differently. Unknown units are treated as KB.
export function parseFilesizeBytes(numStr, unitStr) {
    const n = parseFloat(numStr);
    const u = (unitStr || '').trim().toLowerCase().charAt(0);
    return u === 'g' ? n * 1e9 : u === 'm' ? n * 1e6 : n * 1e3;
}

// LibGen's title cell packs the series, edition, ISBNs, a format badge and (for comics) image sizes into one
// <td>. This pulls the ISBN out (it is shown in the description line), drops the badge and size noise,
// splits the rest on <br> and removes repeats (the series and the title often say the same thing).
// title="..." attributes are stripped first because they can contain a literal "<br>".
function parseLibgenTitleCell(titleCell) {
    let isbn = '';
    const isbnMatch = titleCell.match(/<font color="green">\s*([^<]+)<\/font>/i);
    if (isbnMatch) isbn = isbnMatch[1].split(';')[0].trim();

    const cleaned = titleCell
        .replace(/\stitle="[^"]*"/gi, '')
        .replace(/<nobr>[\s\S]*?<\/nobr>/gi, '')
        .replace(/<font size=1[^>]*>[\s\S]*?<\/font>/gi, '')
        .replace(/<font color="green">[\s\S]*?<\/font>/gi, '');

    const segments = [];
    cleaned.split(/<br\s*\/?>/i).forEach(seg => {
        const t = strip(seg);
        if (!t) return;
        const lower = t.toLowerCase();
        for (let j = segments.length - 1; j >= 0; j--) {
            const kLower = segments[j].toLowerCase();
            if (lower.includes(kLower))      segments.splice(j, 1); // seg supersedes a shorter kept one
            else if (kLower.includes(lower)) return;                // seg is redundant, skip it
        }
        segments.push(t);
    });

    return { title: segments.join(' · '), isbn };
}

// Lowercase, punctuation stripped, spaces collapsed, so "Hollywood, Ending"
// and "hollywood ending" compare equal.
const normText = t => (t || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

// How well a result matches the search, from 0 to 1: the share of the search's meaningful words found in
// the title, author or series. Small words ("the", "for", "is") don't count, accents are ignored and a plural
// matches its singular, so "the word for world is forest" needs word, world and forest.
const STOP = new Set('a an and the of for to in on at by with from is are was be or as it its his her de la le les el los las del der die das und et y du des un une'.split(' '));
const fold = t => normText(String(t || '').normalize('NFD').replace(/\p{M}/gu, ''));
const stem = w => (w.length > 3 ? w.replace(/(?:es|s)$/, '') : w);
function queryWords(q) {
    const all = fold(q).split(' ').filter(w => w.length > 1 || /\d/.test(w));
    const key = all.filter(w => !STOP.has(w));
    return (key.length ? key : all).map(stem);
}
export function relevance(r, q) {
    const words = queryWords(q);
    if (!words.length) return 1;
    const hay = new Set(fold([r.title, r.author, r.series].filter(Boolean).join(' ')).split(' ').map(stem));
    return words.filter(w => hay.has(w)).length / words.length;
}
// 3: every meaningful word, 2: most, 1: a fair share, 0: unrelated (dropped from the results).
export const relevanceBand = (r, q) => { const c = relevance(r, q); return c >= 0.99 ? 3 : c >= 0.6 ? 2 : c >= 0.3 ? 1 : 0; };
// The search minus the words of this result's author's name, when that leaves something: "dune frank herbert"
// against Dune by Frank Herbert is "dune". Words also in the title stay.
function withoutAuthor(r, q) {
    const qw = fold(q).split(' ').filter(Boolean), aw = new Set(fold(r.author).split(' ')), tw = new Set(fold(r.title).split(' '));
    const rest = qw.filter(w => !aw.has(w) || tw.has(w));
    return rest.length && rest.length < qw.length ? rest.join(' ') : '';
}
// The title words of a search that names an author: what most results matching every word agree on once
// their author's name is taken out ('' when the search names no author).
export function titleWordsOf(q, results) {
    const votes = new Map();
    for (const r of results) { const t = r.author && relevanceBand(r, q) === 3 && withoutAuthor(r, q); if (t) votes.set(t, (votes.get(t) || 0) + 1); }
    return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}
// ISBN searches match nothing in titles, so they are never filtered.
const isIsbnQuery = q => /(?:^|\D)(?:97[89])?\d{9}[\dx](?:\D|$)/i.test(String(q || '').replace(/[-\s]/g, ''));

// Share of the query's words found in the title or author. It lets "hollywood ending john green" rank
// the real match above loosely related results.
export function tokenCoverage(r, q) {
    const words = normText(q).split(' ').filter(w => w.length > 1);
    if (!words.length) return 0;
    const hay = ' ' + normText((r.title || '') + ' ' + (r.author || '')) + ' ';
    return words.filter(w => hay.includes(' ' + w + ' ')).length / words.length;
}

export function scoreResult(r, q) {
    let s = 0;
    const fmt  = (r.format   || '').toLowerCase();
    const ttl  = normText(r.title);
    const qn   = normText(q);
    s += FORMAT_SCORE[fmt] || 0;
    // No language bonus: an English bonus used to push English editions up even for foreign-language
    // searches (for example "storia follia"). Title match, format and year already rank well.
    if (ttl === qn)              s += 60;
    else if (ttl.startsWith(qn)) s += 40;
    else if (ttl.includes(qn))   s += 20;
    else {
        const cov = tokenCoverage(r, q);
        s += Math.round(cov * 50);
        if (cov === 1) s += 15;
    }
    if (parseInt(r.filesize || 0) > 50000) s += 5;
    if (r.year && parseInt(r.year) > 0)    s += 3;
    // +8 makes up for the filesize and year bonuses above, which these sources do not supply.
    // +6 nudges openly licensed sources above shadow libraries when scores tie. It is small next to the
    // 20-60 point title-match bonuses.
    if (r.source === 'Project Gutenberg' || r.source === 'OpenStax' || r.source === 'LibreTexts') s += 14;
    return s;
}

// ── LibGen ──────────────────────────────────────────────────────────────────
// Searches libgen.li's /index.php. Results are in <table id="tablelibgen"> with row cells:
// [cover] title, author, publisher, year, language, pages, size, extension, mirror links.
// The download page is /ads.php?md5=HASH (resolveLibgenLinks reads the real link from it).

// Returns the ISBN-10 or ISBN-13 in a query ("ISBN 978-0-547-92822-7" -> "9780547928227"), or '' when the
// query is not an ISBN. The check digit must be right, so a random 10 or 13 digit number is not taken for one.
export function isbnOf(query) {
    const s = String(query || '').replace(/^\s*isbn(?:-1[03])?:?/i, '').replace(/[\s-]/g, '').toUpperCase();
    if (/^\d{9}[\dX]$/.test(s)) {
        const sum = [...s].reduce((t, c, i) => t + (c === 'X' ? 10 : +c) * (10 - i), 0);
        return sum % 11 === 0 ? s : '';
    }
    if (/^97[89]\d{10}$/.test(s)) {
        const sum = [...s].reduce((t, c, i) => t + +c * (i % 2 ? 3 : 1), 0);
        return sum % 10 === 0 ? s : '';
    }
    return '';
}

// LibGen only finds an ISBN in its ISBN column (a title and author search for one returns nothing).
export function libgenSearchParams(query, mode) {
    const isbn = isbnOf(query);
    const params = new URLSearchParams();
    params.append('req', isbn || query);
    if (isbn) params.append('columns[]', 'i'); // ISBN
    else {
        params.append('columns[]', 't'); // title
        params.append('columns[]', 'a'); // author
    }
    // f=file e=edition s=series a=author p=publisher w=work
    ['f','e','s','a','p','w'].forEach(o => params.append('objects[]', o));
    // l=libgen c=comics f=fiction a=articles m=magazines r=fictionRUS s=standards
    const topics = mode === 'audiobooks' ? ['a','m'] : ['l','c','f','a','m','r','s'];
    topics.forEach(t => params.append('topics[]', t));
    // 50 not 25: a new or common-titled book (e.g. "Hollywood, Ending", 2026) can sit
    // past LibGen's first 25 rows for its own exact title; 50 is one request still.
    params.append('res', '50');
    params.append('filesuns', 'all');
    return params;
}

async function searchLibgen(query, mode) {
    const params = libgenSearchParams(query, mode);
    const found = await fetchFirstValid(
        await orderedMirrors('libgen', LIBGEN_MIRRORS),
        m => `${m}/index.php?${params}`,
        text => text.includes('tablelibgen'),
        { headers: { 'Cookie': 'covers=on' }, hedge: 3, ms: 15000 }
    );
    const html = found.text;
    const mirror = found.mirror;

    if (!html) throw new SourceError(found.challengedAll ? 'every LibGen mirror showed a bot check' : 'no LibGen mirror answered in time');

    const tStart = html.indexOf('id="tablelibgen"');
    const tEnd   = html.indexOf('</table>', tStart);
    if (tStart === -1 || tEnd === -1) return [];
    const table = html.slice(tStart, tEnd + 8);

    const results = [];

    // rows[0] is the table's own opening tag, rows[1] is the <th> header row
    const rows = table.split(/<tr[\s>]/i);

    for (let i = 2; i < rows.length; i++) {
        const row = rows[i];
        if (!row.includes('<td')) continue;

        // cells[0] is whatever precedes the first <td>, discard it
        const cells = row.split(/<td[^>]*>/i);
        if (cells.length < 9) continue;

        const firstCell = cells[1] || '';
        const hasCover  = /covers/.test(firstCell);
        const o = hasCover ? 1 : 0;

        // Relative thumbnail path, e.g. /covers/0/MD5-s.jpg or
        // /fictioncovers/1234000/MD5.jpg. Made absolute, used as-is.
        let coverUrl = '';
        if (hasCover) {
            const imgMatch = firstCell.match(/src="([^"]+)"/i);
            if (imgMatch) {
                const src = imgMatch[1];
                const absolute = /^https?:\/\//i.test(src) ? src : mirror + src;
                coverUrl = isHttpUrl(absolute) ? absolute : '';
            }
        }

        const titleCell = cells[1 + o] || '';
        const idMatch = titleCell.match(/href="[^"]*\?id=(\d+)/);
        if (!idMatch) continue;
        const bookId = idMatch[1];

        const { title: rawTitle, isbn } = parseLibgenTitleCell(titleCell);
        if (!rawTitle) continue;

        const author    = strip(cells[2 + o] || '');
        const publisher = strip(cells[3 + o] || '');
        const year      = strip(cells[4 + o] || '').replace(/\D/g, '');
        const language  = strip(cells[5 + o] || '');
        const pages     = strip(cells[6 + o] || '').replace(/\D/g, '');
        const size      = strip(cells[7 + o] || '');
        const ext       = strip(cells[8 + o] || '').toLowerCase();

        const mirrorCell = cells[9 + o] || '';
        const md5Match   = mirrorCell.match(/[?&]md5=([a-fA-F0-9]{32})/i);
        const md5 = md5Match ? md5Match[1].toUpperCase() : '';

        let filesize = 0;
        const szM = size.match(/([\d.]+)\s*(k|m|g)b?/i);
        if (szM) filesize = parseFilesizeBytes(szM[1], szM[2]);

        if (!md5 && !bookId) continue;

        // No fallback cover guess: fictioncovers/ vs covers/ path can't be
        // known without extra metadata, so coverUrl only comes from the table.

        results.push({
            title:       rawTitle,
            author:      author.slice(0, 100),
            publisher,
            year:        year.slice(0, 4),
            language,
            pages:       pages === '0' ? '' : pages,
            isbn,
            filesize,
            format:      ext,
            source:      'Library Genesis',
            downloadUrl: md5
                ? `${mirror}/ads.php?md5=${md5}`
                : `${mirror}/index.php?id=${bookId}`,
            md5,
            coverUrl,
        });
    }

    return results;
}

// The ads.php page has a button linking to get.php?md5=HASH&key=KEY. We fetch ads.php for a result, read
// the key and build the direct URL. It tries a few mirrors, separate from the search mirror, because any
// mirror that serves ads.php will do.
async function resolveLibgenLinks(results, topN = 8, skip = []) {
    const adsMirrors = (await orderedMirrors('libgen', LIBGEN_MIRRORS)).filter(m => !skip.includes(m)).slice(0, 3);

    const toResolve = results.slice(0, topN).filter(r => r.md5);
    await Promise.allSettled(toResolve.map(async r => {
        const why = [];
        for (const adsMirror of adsMirrors) {
            const host = adsMirror.replace(/^https:\/\//, ''), t0 = Date.now();
            try {
                const adsUrl = `${adsMirror}/ads.php?md5=${r.md5.toLowerCase()}`;
                const { text: html } = await fetchText(adsUrl, { ms: 7000, budget: 11000, tries: 2,
                    check: t => /get\.php\?md5=/i.test(t) || 'sent a page without the download key' });
                const keyMatch = html.match(/get\.php\?md5=[a-f0-9]+&(?:amp;)?key=([A-Za-z0-9]+)/i);
                if (!keyMatch) { why.push(`${host}: the download key could not be read`); continue; }
                noteHost(host, true, Date.now() - t0);
                r.directUrl   = `${adsMirror}/get.php?md5=${r.md5.toLowerCase()}&key=${keyMatch[1]}`;
                r.directReady = true;
                delete r._linkError;
                return;
            } catch(e) { noteHost(host, false, 0, e.message); why.push(e.message); }
        }
        if (why.length) r._linkError = 'LibGen: ' + why.join('; ');
    }));
    return results;
}

// ── RoyalLib ────────────────────────────────────────────────────────────────
// The site's live search only matches the start of a title (the query "hobbit" misses "The Hobbit"), so we
// POST the real search page instead. It lists titles and authors but no downloads, so
// resolveRoyalLibLinks() opens each book page for its formats, sizes and cover (same two steps as LibGen).
async function searchRoyalLib(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const { text: html } = await fetchText('https://royallib.com/search/', { ms: 8000, budget: 24000, headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        }, init: {
            method: 'POST',
            body: `to=result&q=${encodeURIComponent(query)}`,
        } });

        // Books card: <li> rows of pp-btitle (link) + pp-bauthor (title attr or link text)
        const secStart = html.indexOf('id="pp-books"');
        if (secStart === -1) return [];
        const secEnd = html.indexOf('</ul>', secStart);
        if (secEnd === -1) return [];
        const section = html.slice(secStart, secEnd);

        const results = [];
        const rowRe = /href="(?:\/\/royallib\.com)?(\/book\/[^"]+)\.html"[^>]*data-rl-id="(\d+)"[^>]*>([^<]+)<\/a>[\s\S]*?class="pp-bauthor"[^>]*>(?:<a[^>]*>)?([^<]*)/g;
        let m;
        while ((m = rowRe.exec(section)) && results.length < 20) {
            const [, bookPath, , rawTitle, rawAuthor] = m;
            const title = strip(rawTitle);
            if (!title) continue;
            results.push({
                title,
                author:      strip(rawAuthor),
                format:      '',
                filesize:    0,
                source:      'RoyalLib',
                downloadUrl: `https://royallib.com${bookPath}.html`,
                coverUrl:    '',
                _bookPath:   bookPath,
            });
        }
        return results;
    } catch(e) { throw e instanceof SourceError ? e : new SourceError('RoyalLib: ' + e.message); }
}

const ROYALLIB_FORMAT_PREFS = ['epub', 'fb2', 'doc', 'rtf', 'txt', 'html'];

// "Кб"/"кб"/"Мб"/"мб" -> parseFilesizeBytes's expected k/m unit char.
export function royallibUnitChar(cyrillic) {
    const c = (cyrillic || '').trim().charAt(0).toLowerCase();
    return c === 'м' ? 'm' : c === 'г' ? 'g' : 'k';
}

// Every format link on a book page answers 200, even for formats that do not exist (the "error" is an
// HTML page). So directUrl is only set from formats actually listed on the book's page, never guessed.
async function resolveRoyalLibLinks(results, topN = 8) {
    const toResolve = results.slice(0, topN).filter(r => r._bookPath);
    await Promise.allSettled(toResolve.map(async r => {
        try {
            const { text: html } = await fetchText(`https://royallib.com${r._bookPath}.html`, { ms: 8000, budget: 18000, tries: 2 });

            // The format spans come after the bv-dl-h label (not inside it), so the block ends at the
            // next section, bv-side, instead of the first </div>.
            const dlStart = html.indexOf('bv-dl-h');
            if (dlStart !== -1) {
                let dlEnd = html.indexOf('bv-side', dlStart);
                if (dlEnd === -1) dlEnd = dlStart + 3000;
                const dlBlock = html.slice(dlStart, dlEnd);
                const found = {};
                const fmtRe = /href="(?:\/\/royallib\.com)?(\/get\/([a-z0-9]+)\/[^"]+\.zip)"[^>]*>[^<]*<\/a><span class="bv-sz">\(([\d.]+)\s*([^)]+)\)/g;
                let fm;
                while ((fm = fmtRe.exec(dlBlock))) {
                    const [, href, fmt, sizeNum, unit] = fm;
                    found[fmt] = { href, sizeNum, unit };
                }
                for (const fmt of ROYALLIB_FORMAT_PREFS) {
                    if (found[fmt]) {
                        r.directUrl   = `https://royallib.com${found[fmt].href}`;
                        r.format      = fmt;
                        r.directReady = true;
                        r.filesize    = parseFilesizeBytes(found[fmt].sizeNum, royallibUnitChar(found[fmt].unit));
                        break;
                    }
                }
            }

            const coverMatch = html.match(/class="bv-cover"[^>]*src="(\/\/[^"]+)"/);
            if (coverMatch) {
                const absolute = 'https:' + coverMatch[1];
                if (isHttpUrl(absolute)) r.coverUrl = absolute;
            }
        } catch(e) { r._linkError = 'RoyalLib: ' + e.message; } // the book page (downloadUrl) still works
    }));
    return results;
}

// ── Anna's Archive ──────────────────────────────────────────────────────────
// Each result: <div class="flex pt-3 pb-3 border-b ...">, containing a cover
// link, a title link (<a href="/md5/HASH" class="...js-vim-focus...">), an
// author link, and a metadata line "English [en] · EPUB · 0.5MB · 2008 · ...".

// Anna's mirrors show a DDoS-Guard bot check, even from home connections, and it can escalate to a human
// check that RaveBSD never tries to solve. Ways past it, in order: the background browser (it remembers a
// check you passed in the Verify view), or a Cookie header pasted into settings (tied to the mirror, IP
// and User-Agent, and it expires). When nothing works Anna's is shown as needing a check; every search still
// asks it again, so it is back as soon as the check passes or the bot check lets this server through.
let annasExpired = false;
const isDdosGuard = t => /<title>DDoS-Guard|\/\.well-known\/ddos-guard\//i.test(t);
let annasNeedsVerify = false;
export const annasStatus = async () => ({
    configured: !!(creds.annas && creds.annas.cookie),
    expired: annasExpired && !!(creds.annas && creds.annas.cookie),
    needsVerify: annasNeedsVerify,
    browser: await browserAvailable(),
    verifyOpen: verifyWindowOpen(),
});
// Verification starts on a search page: that is where the site's check appears, the home page is not gated.
export const annasVerifyUrl = () => ((creds.annas && creds.annas.mirror) || slumOrder('annas', ANNAS_MIRRORS)[0]).replace(/\/+$/, '') + '/search?q=dune';
// 'solved' (real results), 'captcha' (a human check is showing), or 'loading'.
export const annasPageState = html =>
    html.includes('ddg-captcha') ? 'captcha'
    : ((html.includes('js-vim-focus') || html.includes('/md5/')) && !isDdosGuard(html)) ? 'solved' : 'loading';

// Called when the user finishes remote verification: did the check actually pass?
export async function annasRecheck() {
    const html = await browserGet(annasVerifyUrl(), {
        timeoutMs: 15000,
        isReady: t => (t.includes('js-vim-focus') || t.includes('/md5/')) && !isDdosGuard(t) || t.includes('ddg-captcha'),
    });
    const solved = !!html && !html.includes('ddg-captcha') && !isDdosGuard(html);
    annasNeedsVerify = !solved;
    return solved;
}

async function searchAnnas(query, mode) {
    const unavailable = () => Object.assign([], { unavailable: true });
    const a = creds.annas && creds.annas.cookie ? creds.annas : null;
    const mirrors = a ? [(a.mirror || ANNAS_MIRRORS[0]).replace(/\/+$/, '')] : await orderedMirrors('annas', ANNAS_MIRRORS);
    const headers = a ? { Cookie: a.cookie, ...(a.ua ? { 'User-Agent': a.ua } : {}) } : {};
    const extra = mode === 'audiobooks' ? '&ext=mp3&ext=m4b&ext=aac' : '';
    const found = await fetchFirstValid(
        mirrors,
        m => `${m}/search?q=${encodeURIComponent(query)}${extra}`,
        // Absence of the result markers on a non-challenge page means a parked
        // or error page, not zero results.
        text => (text.includes('js-vim-focus') || text.includes('/md5/')) ? true : (isDdosGuard(text) ? 'challenged' : false),
        { ms: 8000, headers }
    );
    if (found.mirror) { annasExpired = false; annasNeedsVerify = false; return parseAnnasHtml(found.text, found.mirror); }
    if (found.challengedAll && !verifyWindowOpen()) {
        // Plain fetch is challenged: try the background browser, whose profile remembers a check the user
        // already passed. The code never tries to solve a human check itself.
        const mirror = mirrors[0];
        const html = await browserGet(`${mirror}/search?q=${encodeURIComponent(query)}${extra}`, {
            timeoutMs: 15000,
            isReady: t => (t.includes('js-vim-focus') || t.includes('/md5/')) && !isDdosGuard(t) || t.includes('ddg-captcha'),
        });
        if (html && !html.includes('ddg-captcha') && !isDdosGuard(html)) { annasExpired = false; annasNeedsVerify = false; return parseAnnasHtml(html, mirror); }
        annasNeedsVerify = !!html;
    }
    if (found.challengedAll) { if (a) annasExpired = true; return unavailable(); }
    throw new SourceError("no Anna's Archive mirror answered in time");
}

function parseAnnasHtml(html, mirror) {
    const results = [];

    // Pattern for title anchor:
    // <a href="/md5/HASH" class="...js-vim-focus...">TITLE TEXT</a>
    const titlePattern = /<a\s[^>]*href="(\/md5\/[a-f0-9]+)"[^>]*class="[^"]*js-vim-focus[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;

    let m;
    while ((m = titlePattern.exec(html)) !== null) {
        const href  = m[1]; // /md5/HASH
        const title = strip(m[2]);
        if (!title || title.length < 2) continue;

        const md5 = href.replace('/md5/', '').toUpperCase();

        // Cover <img> sits in an <a href="/md5/HASH"> just before the title
        // link, so look back up to 1200 chars to catch it.
        const preContext = html.slice(Math.max(0, m.index - 1200), m.index);
        let coverUrl = '';
        // libgen.li's fictioncovers CDN is what Anna's Archive actually uses
        const coverImgMatch = preContext.match(/src="(https?:\/\/libgen\.li\/fictioncovers\/[^"]+\.(?:jpg|jpeg|png|webp))"/i);
        if (coverImgMatch) {
            coverUrl = coverImgMatch[1];
        } else {
            const fallbackCover = preContext.match(/src="(https?:\/\/[^"]*(?:covers|thumb)[^"]*\.(?:jpg|jpeg|png|webp))"/i);
            if (fallbackCover) coverUrl = fallbackCover[1];
        }

        const context = html.slice(m.index + m[0].length, m.index + m[0].length + 1200);

        // Author link is tagged with an icon-[mdi--user-edit] span
        let author = '';
        const authorMatch = context.match(/<a[^>]*href="\/search\?q=[^"]*"[^>]*>[\s\S]*?icon-\[mdi--user-edit\][\s\S]*?<\/a>/i);
        if (authorMatch) {
            author = strip(authorMatch[0]);
        } else {
            const fallbackAuthor = context.match(/<a[^>]*href="\/search\?q=([^"]*)"[^>]*>([^<]*)<\/a>/i);
            if (fallbackAuthor) author = strip(fallbackAuthor[2]);
        }

        // "text-gray-800" div holds e.g. "English [en] · EPUB · 0.5MB · 2008 · ..."
        let format = '', language = '', year = '', filesize = 0;
        const metaMatch = context.match(/<div[^>]*text-gray-800[^>]*>([\s\S]*?)<\/div>/i);
        if (metaMatch) {
            const metaText = strip(metaMatch[1]);
            const langM = metaText.match(/([A-Za-z]+)\s*\[([a-z]{2})\]/);
            if (langM) language = langM[1];

            const fmtM = metaText.match(/\b(epub|mobi|fb2|azw3|pdf|djvu|cbz|cbr|doc|docx|txt|mp3|m4b)\b/i);
            if (fmtM) format = fmtM[1].toLowerCase();

            const szM = metaText.match(/([\d.]+)\s*(KB|MB|GB)/i);
            if (szM) filesize = parseFilesizeBytes(szM[1], szM[2]);

            const yearM = metaText.match(/\b(1[89]\d{2}|20[012]\d)\b/);
            if (yearM) year = yearM[1];
        }

        results.push({
            title,
            author,
            year,
            format,
            filesize,
            language,
            source:      "Anna's Archive",
            downloadUrl: `${mirror}${href}`,
            md5,
            coverUrl,
        });
    }

    return results.slice(0, 20);
}

// ── Internet Archive ────────────────────────────────────────────────────────

// Internet Archive's search reads q over every field (descriptions, subjects, reviews), so with the words given as
// they are and sorted by downloads, its most popular items came first whatever was searched. Here every word must
// be in the title or the creator, and the order is the archive's own relevance.
export function iaQuery(query) {
    const words = normText(query).split(' ').filter(w => w.length > 1 || /\d/.test(w));
    const key = words.filter(w => !STOP.has(w));
    return (key.length ? key : words).slice(0, 12).map(w => `(title:${w} OR creator:${w})`).join(' AND ');
}

async function searchArchive(query, mode) {
    const mediaType = mode === 'audiobooks' ? 'audio' : 'texts';
    const q = iaQuery(query);
    if (!q) return [];
    const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}+AND+mediatype:${mediaType}+AND+NOT+collection:(inlibrary+OR+printdisabled)+AND+NOT+access-restricted-item:true&fl[]=identifier,title,creator,year,format,downloads,language&rows=10&page=1&output=json`;
    const data = await fetchJson(url, { ms: 8000, budget: 24000, check: d => !!(d && d.response) || 'answered without search results (an error page)' });
    const docs = (data.response && data.response.docs) || [];
    // No fallback to formats[0]: the format field lists every file in the item (liner notes,
    // torrents, thumbnails), so the first entry often showed the wrong type. Leave it blank and
    // resolveArchiveLinks() below fills in the real one.
    const preferred = mode === 'audiobooks'
        ? ['MP3', 'VBR MP3', '128Kbps MP3', '64Kbps MP3', 'Ogg Vorbis', 'FLAC']
        : ['EPUB', 'MOBI', 'PDF', 'Text', 'DjVu'];
    return docs.map(doc => {
        const formats = Array.isArray(doc.format) ? doc.format : [doc.format].filter(Boolean);
        const best = preferred.find(f => formats.some(df => df && df.toLowerCase().includes(f.toLowerCase())));
        return {
            title:       (Array.isArray(doc.title) ? doc.title[0] : doc.title) || 'Unknown Title',
            author:      Array.isArray(doc.creator) ? doc.creator.join(', ') : (doc.creator || ''),
            year:        String(doc.year || ''),
            format:      best ? best.toLowerCase() : '',
            filesize:    0,
            language:    Array.isArray(doc.language) ? doc.language[0] : (doc.language || ''),
            source:      'Internet Archive',
            downloadUrl: `https://archive.org/details/${doc.identifier || ''}`,
            // Archive.org provides book covers via their thumbnail API
            coverUrl: doc.identifier ? `https://archive.org/services/img/${doc.identifier}` : '',
            identifier: doc.identifier || '',
            // Always in "Other results" on the page (mostly podcasts and recordings, not the book itself).
            aside: 'source',
        };
    });
}

// Turns an Internet Archive /details/ item into a direct /download/ file URL. The metadata endpoint
// lists every file in the item, and we pick the best one for the mode (ebook or audio formats).
const IA_EBOOK_EXTS = ['epub', 'pdf', 'mobi', 'azw3', 'djvu', 'txt'];
const IA_AUDIO_EXTS = ['mp3', 'm4b', 'm4a', 'flac'];

// "13 h 6 min" from seconds; also used for LibriVox.
export const lengthText = secs => { const m = Math.round(secs / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) + ' min' : ''}`; };
// A track's length in the item metadata: seconds ("1234.5") or a clock ("20:34", "1:02:03").
const iaSecs = v => { const t = String(v || ''); return t.includes(':') ? t.split(':').reduce((a, x) => a * 60 + (+x || 0), 0) : +t || 0; };
// Audio items usually hold the book in several formats (VBR MP3, 64Kbps MP3, Ogg...). One format's tracks
// together are the audiobook: their sizes and lengths add up, and several tracks come as the archive's zip.
const IA_AUDIO_FORMATS = ['VBR MP3', '128Kbps MP3', '64Kbps MP3', 'MP3', 'Apple Lossless Audio', 'M4B', 'Ogg Vorbis', 'Flac'];
function iaAudioBook(identifier, files) {
    const audio = files.filter(f => IA_AUDIO_EXTS.some(e => (f.name || '').toLowerCase().endsWith('.' + e)) && f.source !== 'metadata');
    const fmt = IA_AUDIO_FORMATS.find(x => audio.some(f => f.format === x)) || (audio[0] && audio[0].format);
    const tracks = audio.filter(f => f.format === fmt);
    if (!tracks.length) return null;
    const size = tracks.reduce((a, f) => a + (parseInt(f.size) || 0), 0), secs = tracks.reduce((a, f) => a + iaSecs(f.length), 0);
    const kbps = (String(fmt).match(/(\d+)Kbps/i) || [])[1];
    return {
        url: tracks.length === 1 ? `https://archive.org/download/${identifier}/${encodeURIComponent(tracks[0].name)}`
            : `https://archive.org/compress/${identifier}/formats=${encodeURIComponent(fmt)}&file=/${identifier}.zip`,
        format: tracks.length === 1 ? tracks[0].name.split('.').pop().toLowerCase() : 'zip',
        size, length: secs > 60 ? lengthText(secs) : '', bitrate: kbps ? kbps + ' kbps' : '', tracks: tracks.length,
    };
}

async function resolveArchiveLinks(results, mode, topN = 10) {
    const exts = mode === 'audiobooks' ? IA_AUDIO_EXTS : IA_EBOOK_EXTS;
    const toResolve = results.slice(0, topN).filter(r => r.identifier);
    await Promise.allSettled(toResolve.map(async r => {
        try {
            const meta = await fetchJson(`https://archive.org/metadata/${r.identifier}`, { ms: 8000, budget: 20000 });
            const files = Array.isArray(meta.files) ? meta.files : [];
            const book = mode === 'audiobooks' && iaAudioBook(r.identifier, files);
            if (book) {
                Object.assign(r, { directUrl: book.url, directReady: true, format: book.format, tracks: book.tracks });
                if (book.size) r.filesize = book.size;
                if (book.length) r.length = book.length;
                if (book.bitrate) r.bitrate = book.bitrate;
                return;
            }
            let best = null;
            for (const ext of exts) {
                best = files.find(f => (f.name || '').toLowerCase().endsWith('.' + ext));
                if (best) break;
            }
            if (best) {
                r.directUrl   = `https://archive.org/download/${r.identifier}/${encodeURIComponent(best.name)}`;
                r.directReady = true;
                if (!r.format) r.format = best.name.split('.').pop().toLowerCase();
                const size = parseInt(best.size);
                if (size > 0) r.filesize = size;
            }
        } catch(e) { r._linkError = 'Internet Archive: ' + e.message; } // downloadUrl still points at the /details/ page
    }));
    return results;
}

// ── Project Gutenberg ─────────────────────────────────────────────────────────
// Public-domain ebooks, searched through gutenberg.org's OPDS feed. The search answer is the direct link.
async function searchGutenberg(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        // gutenberg.org's own OPDS search feed (Gutendex, the JSON mirror used before, went unreliable). Each
        // entry gives the book number, title and author; file and cover addresses follow from the number.
        const { text: xml } = await fetchText(`https://www.gutenberg.org/ebooks/search.opds/?query=${encodeURIComponent(query)}`, { ms: 8000, budget: 24000,
            headers: { 'Accept': 'application/atom+xml' }, check: t => t.includes('<feed') || 'sent a page instead of its search feed' });
        const out = [];
        for (const e of xml.split('<entry>').slice(1)) {
            const id = (e.match(/<id>[^<]*\/ebooks\/(\d+)\.opds<\/id>/) || [])[1];
            if (!id) continue; // "sort by", "next page" and other navigation entries
            const title = strip((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
            const file = `https://www.gutenberg.org/ebooks/${id}.epub3.images`;
            out.push({
                title:       title || 'Unknown Title',
                author:      strip((e.match(/<content type="text">([\s\S]*?)<\/content>/) || [])[1] || ''),
                year:        '',
                format:      'epub',
                filesize:    0,
                language:    '',
                source:      'Project Gutenberg',
                downloadUrl: file,
                directUrl:   file,
                pageUrl:     `https://www.gutenberg.org/ebooks/${id}`,
                coverUrl:    `https://www.gutenberg.org/cache/epub/${id}/pg${id}.cover.medium.jpg`,
            });
            if (out.length >= 10) break;
        }
        return out;
    } catch(e) { throw e instanceof SourceError ? e : new SourceError('Project Gutenberg: ' + e.message); }
}

// ── OpenStax ──────────────────────────────────────────────────────────────────
// A small list (about 130 titles) of English textbooks. There is no search endpoint, but the whole list is
// one request, so titles are matched locally. Each match needs one more request to its detail page for
// the real PDF link (pdf_url).
async function searchOpenStax(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const listData = await fetchJson('https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&limit=250', { ms: 8000, budget: 16000 });
        const books = Array.isArray(listData.items) ? listData.items : [];
        const qn = query.toLowerCase().trim();
        const matches = books.filter(b => (b.title || '').toLowerCase().includes(qn)).slice(0, 5);
        if (!matches.length) return [];

        const details = await Promise.all(matches.map(async b => {
            try {
                const detailUrl = b.meta && b.meta.detail_url;
                if (!detailUrl) return null;
                return await fetchJson(detailUrl, { ms: 6000, budget: 10000, tries: 2 });
            } catch(e) { return null; }
        }));

        const out = [];
        for (const d of details) {
            if (!d || !d.pdf_url) continue; // no downloadable file for this title
            out.push({
                title:       d.title || 'Unknown Title',
                author:      Array.isArray(d.authors) ? d.authors.map(a => (a.value && a.value.name) || '').filter(Boolean).join(', ') : '',
                year:        d.publish_date ? String(d.publish_date).slice(0, 4) : '',
                format:      'pdf',
                filesize:    0,
                language:    'en',
                source:      'OpenStax',
                downloadUrl: d.pdf_url,
                directUrl:   d.pdf_url,
                pageUrl:     (d.meta && d.meta.html_url) || '',
                directReady: true,
                coverUrl:    d.cover_url || '',
            });
        }
        return out;
    } catch(e) { throw e instanceof SourceError ? e : new SourceError('OpenStax: ' + e.message); }
}

// ── LibreTexts (via the LibreCommons catalog) ─────────────────────────────────
// LibreTexts has no public API, but its catalog site commons.libretexts.org does (found by watching the
// site's own search requests). Use ?searchQuery=; ?search= is silently ignored and returns the whole
// catalog. Each entry links to a ready-made full-book PDF on batch.libretexts.org.
async function searchLibreTexts(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const url = `https://commons.libretexts.org/api/v1/search/books-v2?searchQuery=${encodeURIComponent(query)}&limit=10&page=1`;
        const data = await fetchJson(url, { ms: 8000, budget: 24000 });
        const books = Array.isArray(data.results) ? data.results : [];
        const out = [];
        for (const b of books) {
            const pdfUrl = b.links && b.links.pdf;
            if (!pdfUrl) continue; // not yet batch-generated for this title
            out.push({
                title:       b.title || 'Unknown Title',
                author:      b.author || '',
                year:        '',
                format:      'pdf',
                filesize:    0,
                language:    '',
                source:      'LibreTexts',
                downloadUrl: pdfUrl,
                directUrl:   pdfUrl,
                pageUrl:     (b.links && b.links.online) || '',
                directReady: true,
                coverUrl:    b.thumbnail || '',
            });
        }
        return out;
    } catch(e) { throw e instanceof SourceError ? e : new SourceError('LibreTexts: ' + e.message); }
}

// ── Memory of the World ────────────────────────────────────────────────────
// library.memoryoftheworld.org is a public Calibre library (about 160k books) with a JSON search at
// /search?q=, no login and no bot check. It is mostly modern books, not public domain, so it does not get
// the open-licence score bonus in scoreResult(). File URLs are built from the JSON
// (library_url + dir_path + file_name), so no extra resolve request is needed.
const MOTW_FORMAT_PREFS = ['epub', 'pdf', 'mobi', 'azw3'];

// Encode each path segment separately so the slashes stay as separators.
function motwEncodePath(path) {
    return path.split('/').map(seg => seg ? encodeURIComponent(seg) : '').join('/');
}

async function searchMemoryOfTheWorld(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const url = `https://library.memoryoftheworld.org/search?q=${encodeURIComponent(query)}`;
        const data = await fetchJson(url, { ms: 8000, budget: 24000 });
        const books = Array.isArray(data._items) ? data._items : [];
        const out = [];
        for (const b of books.slice(0, 10)) {
            const formats = Array.isArray(b.formats) ? b.formats : [];
            let picked = null;
            for (const pref of MOTW_FORMAT_PREFS) {
                picked = formats.find(f => f.format === pref);
                if (picked) break;
            }
            if (!picked) continue; // nothing in a downloadable format
            const base = 'https://library.memoryoftheworld.org';
            const fileUrl = base + motwEncodePath((b.library_url || '') + (picked.dir_path || '') + picked.file_name);
            const coverUrl = b.cover_url ? base + motwEncodePath((b.library_url || '') + b.cover_url) : '';
            out.push({
                title:       b.title || 'Unknown Title',
                author:      Array.isArray(b.authors) ? b.authors.join(', ') : '',
                year:        b.pubdate ? String(b.pubdate).slice(0, 4) : '',
                format:      picked.format,
                filesize:    picked.size || 0,
                language:    Array.isArray(b.languages) ? b.languages[0] : '',
                source:      'Memory of the World',
                downloadUrl: fileUrl,
                directUrl:   fileUrl,
                directReady: true,
                coverUrl,
            });
        }
        return out;
    } catch(e) { throw e instanceof SourceError ? e : new SourceError('Memory of the World: ' + e.message); }
}

// ── LibriVox ────────────────────────────────────────────────────────────────
// Public domain audiobooks read by volunteers. It has a JSON API (librivox.org/api/info), but title search
// only matches the START of a title, so we send ^query. Each result's url_zip_file is a real direct
// download (a zip of the chapter MP3s).
async function searchLibriVox(query, mode) {
    if (mode !== 'audiobooks') return [];
    try {
        // Titles match from their start and are kept without a leading article ("Raven", not "The Raven").
        // A search with the author's name in it finds nothing; the title retry in runFullSearch covers that.
        const url = 'https://librivox.org/api/feed/audiobooks/?' + new URLSearchParams({
            title: '^' + query.trim().replace(/^(the|a|an)\s+/i, ''),
            format: 'json',
            extended: '1',
            limit: '10',
        });
        // LibriVox answers 404 with {"error": "Audiobooks could not be found"} when nothing matches.
        const data = await fetchJson(url, { ms: 8000, budget: 24000, accept: res => res.ok || res.status === 404 });
        const books = Array.isArray(data && data.books) ? data.books : [];
        const out = [];
        for (const b of books) {
            if (!b.url_zip_file) continue; // not yet packaged for download
            out.push({
                title:       b.title || 'Unknown Title',
                author:      Array.isArray(b.authors) ? b.authors.map(a => [a.first_name, a.last_name].filter(Boolean).join(' ')).join(', ') : '',
                year:        b.copyright_year && b.copyright_year !== '0' ? b.copyright_year : '',
                format:      'zip',
                // The zip is LibriVox's 64 kbps MP3s, so its size follows from the running time.
                filesize:    b.totaltimesecs > 0 ? b.totaltimesecs * 8000 : 0,
                length:      b.totaltimesecs > 60 ? lengthText(b.totaltimesecs) : '',
                bitrate:     '64 kbps',
                abridged:    false, // LibriVox records whole texts
                // The readers of its sections: one for a solo reading, several for a group one.
                narrator:    [...new Set((b.sections || []).flatMap(s => (s.readers || []).map(x => x.display_name)).filter(Boolean))].slice(0, 3).join(', '),
                language:    b.language || '',
                source:      'LibriVox',
                downloadUrl: b.url_zip_file,
                directUrl:   b.url_zip_file,
                pageUrl:     b.url_librivox || '',
                directReady: true,
                coverUrl:    /archive\.org\/details\/[^/?#]+/.test(b.url_iarchive || '') ? 'https://archive.org/services/img/' + b.url_iarchive.match(/details\/([^/?#]+)/)[1] : '',
            });
        }
        return out;
    } catch(e) { throw e instanceof SourceError ? e : new SourceError('LibriVox: ' + e.message); }
}

// ── AudiobookBay (magnet links) ──────────────────────────────────────────────
// A torrent index, not a file host. Detail pages show an Info Hash and tracker URLs but no magnet link,
// so we build one: magnet:?xt=urn:btih:HASH&dn=NAME&tr=TRACKER1&tr=TRACKER2
// Its domains change. Checked 2026-11-23: only .lu has a valid certificate (.fi and .is expired, .se and .nl
// name another site); the others stay listed in case they are fixed, and are only tried after .lu fails. A bad
// certificate is never accepted. Add new domains here.
const ABB_MIRRORS = ['https://audiobookbay.lu', 'https://audiobookbay.fi', 'https://audiobookbay.is', 'https://audiobookbay.se', 'https://audiobookbay.nl'];
// Does AudiobookBay answer on this exit? Its homepage, with its own name on it.
const abbAnswers = async () => { const { text } = await fetchText(ABB_MIRRORS[0] + '/', { ms: 10000, budget: 15000, tries: 1, check: t => /audiobook ?bay/i.test(t) || 'not AudiobookBay' }); return !!text; };

// AudiobookBay answers a request it takes for a bot with its homepage: same address, its "latest uploads" list
// instead of the search results or the post. That is a failure to report (and try again), not "nothing found".
const ABB_BOT = 'sent its homepage instead (it does that when it takes this server for a bot)';
const abbHomepage = res => { try { const u = new URL(res.url); return u.pathname === '/' && !u.searchParams.get('s'); } catch (e) { return false; } };
export function abbSearchPage(html, res) {
    // The archiveTitle heading only appears on a search answer; the homepage's list uses the same post markup.
    if (html.includes('archiveTitle')) return true;
    if (/nothing found|no results|not found/i.test(html) && !html.includes('<div class="post">')) return true;
    return abbHomepage(res) || html.includes('<div class="post">') ? ABB_BOT : 'sent a page that is not a search answer';
}

async function searchAudiobookBay(query) {
    // A query with uppercase letters is redirected to the homepage (the site treats it as a bot).
    // Search is case-insensitive, so lowercase it.
    const lowerQuery = query.toLowerCase();
    const why = [];
    for (const mirror of rankMirrors(ABB_MIRRORS, hostHealth)) {
        // cat=undefined,undefined matches what the site's own search box sends
        const url = `${mirror}/?s=${encodeURIComponent(lowerQuery)}&cat=undefined%2Cundefined`;
        const host = hostOf(url), t0 = Date.now();
        try {
            const { text } = await fetchText(url, { ms: 9000, budget: mirror === ABB_MIRRORS[0] ? 26000 : 8000, check: abbSearchPage });
            noteHost(host, true, Date.now() - t0);
            return parseAbbSearchHtml(text, mirror);
        } catch (e) { noteHost(host, false, 0, e.message); why.push(e.message); }
    }
    // Nothing answered. If the connection to AudiobookBay never opens while other sites answer, it refuses this
    // VPN exit: RaveBSD looks for one it answers on (rotate.js), and the failure says so.
    const how = !canRotate() ? '' : await refusesExit(ABB_MIRRORS[0] + '/').then(no => no ? findExit('audiobookbay', 'AudiobookBay', abbAnswers) : '').catch(() => '');
    throw new SourceError(exitWords(how) ? `AudiobookBay: ${exitWords(how)}` : why[0] || 'AudiobookBay did not answer');
}

function parseAbbSearchHtml(html, mirror) {
    const results = [];
    const blocks = html.split('<div class="post">').slice(1);

    for (const block of blocks) {
        const titleMatch = block.match(/<div class="postTitle"><h2><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!titleMatch) continue;

        let href = titleMatch[1];
        if (href.startsWith('/')) href = mirror + href;
        const title = strip(titleMatch[2]);
        if (!title) continue;

        let language = '';
        const categories = [];
        const infoMatch = block.match(/<div class="postInfo">([\s\S]*?)<\/div>/i);
        if (infoMatch) {
            // Matched on the raw HTML: stripping the tags first would run "English" and "Keywords" together.
            const langM = infoMatch[1].match(/Language:\s*([A-Za-z]+)/i);
            if (langM) language = langM[1];

            // Categories are separated by &nbsp;. Split on that, not on spaces, because some names
            // contain a space (for example "Misc. Non-fiction").
            const catMatch = infoMatch[1].match(/Category:\s*([\s\S]*?)<br/i);
            if (catMatch) {
                catMatch[1].split('&nbsp;').map(s => strip(s)).filter(Boolean).forEach(c => {
                    if (!categories.includes(c)) categories.push(c);
                });
            }
        }

        // Unlike LibGen there is no fallback cover here, so this is where the isHttpUrl check matters.
        const coverMatch = block.match(/<img src="([^"]+)"/i);
        const coverUrl = coverMatch && isHttpUrl(coverMatch[1]) ? coverMatch[1] : '';

        results.push({ title, detailUrl: href, language, categories, coverUrl });
    }

    return results.slice(0, 15);
}

// A post page: the Info Hash and trackers (from which the magnet is built), format, size, author, narrator,
// bitrate and abridged. Table cells may carry attributes and the labels their colon or not, so the patterns allow
// both. Exported for the tests.
export function parseAbbPost(html, title = '') {
    const cell = label => (html.match(new RegExp(label + ':?\\s*</t[dh]>\\s*<td[^>]*>([\\s\\S]*?)</td>', 'i')) || [])[1];
    const hash = ((cell('Info Hash') || '').match(/\b([a-fA-F0-9]{40})\b/) || html.match(/Info\s*Hash[^a-fA-F0-9]{0,200}?\b([a-fA-F0-9]{40})\b/i) || [])[1] || '';
    if (!hash) return null;
    const trackers = [];
    const announce = cell('Announce URL');
    if (announce) trackers.push(strip(announce));
    const trackerRe = /Tracker:?\s*<\/t[dh]>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
    let tm;
    while ((tm = trackerRe.exec(html)) !== null) trackers.push(strip(tm[1]));
    const uniqTrackers = [...new Set(trackers.filter(t => /^(udp|https?|wss?):\/\//i.test(t)))];
    let magnet = `magnet:?xt=urn:btih:${hash.toLowerCase()}&dn=${encodeURIComponent(title)}`;
    uniqTrackers.forEach(t => { magnet += `&tr=${encodeURIComponent(t)}`; });

    const fmtMatch = html.match(/class=['"]format['"][^>]*>([^<]+)</i);
    let filesize = 0;
    const sizeMatch = html.match(/(?:Combined File Size|File Size):?\s*<\/t[dh]>\s*<td[^>]*>[\s\S]*?<span[^>]*>([\d.]+)<\/span>\s*(\w+)/i)
        || html.match(/(?:Combined File Size|File Size):?\s*<\/t[dh]>\s*<td[^>]*>\s*([\d.]+)\s*(\w+)/i);
    if (sizeMatch) filesize = parseFilesizeBytes(sizeMatch[1], sizeMatch[2]);
    // "Written by", author span
    const authorMatch = html.match(/<span class=['"]author['"][^>]*>([^<]+)<\/span>/i);
    // "Read by", one or more narrator spans
    const narrators = [];
    const narratorRe = /<span class=['"]narrator['"][^>]*>([^<]+)<\/span>/gi;
    let nm;
    while ((nm = narratorRe.exec(html)) !== null) { const n = strip(nm[1]); if (n && !narrators.includes(n)) narrators.push(n); }
    // Bitrate appears in two different template variants across postings:
    // a classed span (e.g. "Mixed") or plain text "Bit Rate: 125 kbps".
    let bitrate = '';
    const bitrateSpanMatch = html.match(/<span class=['"]bitrate['"][^>]*>([^<]+)<\/span>/i);
    if (bitrateSpanMatch) bitrate = strip(bitrateSpanMatch[1]);
    else { const m = html.match(/Bit Rate:\s*([^<\n]+?)(?:<br|\s*<\/p>)/i); if (m) bitrate = strip(m[1]); }
    const abridgedMatch = html.match(/<span class=['"]is_abridged['"][^>]*>([^<]+)<\/span>/i);
    const abridged = abridgedMatch ? strip(abridgedMatch[1]) : '';
    return {
        magnet, infoHash: hash.toLowerCase(),
        format: fmtMatch ? fmtMatch[1].trim().toLowerCase() : '',
        filesize, author: authorMatch ? strip(authorMatch[1]) : '', narrator: narrators.join(', '), bitrate,
        // "Unabridged" / "Abridged" on the page; null when it does not say.
        abridged: /unabridged/i.test(abridged) ? false : /abridged/i.test(abridged) ? true : null,
    };
}

// Reads one post, trying again when the site is slow or sends its homepage. Throws SourceError with the reason.
async function readAbbPost(r) {
    const url = r.detailUrl || r.downloadUrl;
    if (!isHttpUrl(url)) throw new SourceError('this result has no post address');
    const { text } = await fetchText(url, { ms: 9000, budget: 28000,
        check: (t, res) => /Info\s*Hash/i.test(t) ? true : abbHomepage(res) || t.split('<div class="post">').length > 3 ? ABB_BOT : 'sent a page without the torrent details' });
    const info = parseAbbPost(text, r.title);
    if (!info) throw new SourceError('the post has no readable Info Hash');
    return info;
}

// The fields a post adds to a result. Size, format and author only replace what the search page did not say.
function applyAbbPost(r, info) {
    r.magnet = info.magnet; r.infoHash = info.infoHash;
    if (info.format) r.format = info.format;
    if (info.filesize) r.filesize = info.filesize;
    if (info.author && !r.author) r.author = info.author;
    if (info.narrator) r.narrator = info.narrator;
    if (info.bitrate) r.bitrate = info.bitrate;
    if (info.abridged !== null) r.abridged = info.abridged;
    delete r._linkError;
}

// Plain (JSON API) searches read the first posts right away, a few at a time: many requests at once look like
// abuse to the site.
const ABB_RESOLVE_BATCH_SIZE = 2;
async function resolveAbbMagnets(results, topN = 8) {
    const toResolve = results.slice(0, topN);
    for (let i = 0; i < toResolve.length; i += ABB_RESOLVE_BATCH_SIZE) {
        await Promise.allSettled(toResolve.slice(i, i + ABB_RESOLVE_BATCH_SIZE).map(async r => {
            try { applyAbbPost(r, await readAbbPost(r)); }
            catch (e) { r._linkError = 'AudiobookBay: ' + e.message; console.warn(`[AudiobookBay] post not read: ${e.message}`); }
        }));
    }
    return results.filter(r => r.magnet);
}

function mapAbbResults(results) {
    return results.map(r => ({
        title:       r.title,
        author:      r.author || '',
        year:        '',
        format:      r.format || '',
        filesize:    r.filesize || 0,
        language:    r.language || '',
        source:      'AudiobookBay',
        downloadUrl: r.detailUrl,
        detailUrl:   r.detailUrl,
        magnet:      r.magnet,
        infoHash:    r.infoHash,
        coverUrl:    r.coverUrl || '',
        narrator:    r.narrator || '',
        bitrate:     r.bitrate || '',
        abridged:    typeof r.abridged === 'boolean' ? r.abridged : null,
        categories:  r.categories || [],
        ...(r._linkError ? { _linkError: r._linkError } : {}),
    }));
}

// ── AudiobooksBee ────────────────────────────────────────────────────────────
// A WordPress site. ?s= is its built-in search and also matches post text and tags, so some results are
// off-topic; scoreResult() ranks those down. The search page has no download link, so
// resolveAudiobooksBeeLinks() reads each post for its file-host link (usually rg.to, Rapidgator).

async function searchAudiobooksBee(query) {
    const url = `https://audiobooksbee.com/?s=${encodeURIComponent(query)}`;
    const { text: html } = await fetchText(url, { ms: 9000, budget: 26000 });
    return parseAudiobooksBeeSearchHtml(html);
}

function parseAudiobooksBeeSearchHtml(html) {
    const results = [];
    // Each result is a WordPress post (the theme changed from "col_item" cards to plain post articles).
    const blocks = html.split(/<article\b(?=[^>]*\b(?:id="post-|class="col_item))/).slice(1);

    for (const block of blocks) {
        const titleMatch = block.match(/<h2[^>]*><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/i);
        if (!titleMatch) continue;

        const href = titleMatch[1];
        let title = strip(titleMatch[2]);
        if (!title) continue;

        // Post titles look like "<Title> By <Author>". Split them so the author gets its own field,
        // like every other source (the dedup in mergeAndRank uses the author too).
        let author = '';
        const byMatch = title.match(/^(.*?)\s+By\s+(.+)$/);
        if (byMatch) { title = byMatch[1].trim(); author = byMatch[2].trim(); }

        const coverMatch = block.match(/<img[^>]*?\b(?:data-src|src)="([^"]+)"/i);
        const coverUrl = coverMatch && isHttpUrl(coverMatch[1]) ? coverMatch[1] : '';

        results.push({ title, author, detailUrl: href, downloadUrl: href, coverUrl });
    }

    return results.slice(0, 15);
}

const ABB_BEE_RESOLVE_BATCH_SIZE = 4;

async function resolveAudiobooksBeeLinks(results, topN = 5) {
    const toResolve = results.slice(0, topN);

    for (let i = 0; i < toResolve.length; i += ABB_BEE_RESOLVE_BATCH_SIZE) {
        const batch = toResolve.slice(i, i + ABB_BEE_RESOLVE_BATCH_SIZE);
        await Promise.allSettled(batch.map(async r => {
            try {
                const { text: html } = await fetchText(r.detailUrl, { ms: 8000, budget: 18000, tries: 2 });

                // rg.to is Rapidgator's short domain: one link per post, after a "Download" label.
                // Rapidgator's free download has its own wait timer, so this is a link to a file page,
                // not a direct file.
                const linkMatch = html.match(/href="(https:\/\/rg\.to\/file\/[^"]+)"/i);
                if (!linkMatch) return;
                r.downloadUrl = linkMatch[1];

                const fmtMatch = r.downloadUrl.match(/\.(m4b|mp3|zip|flac)\.html/i);
                if (fmtMatch) r.format = fmtMatch[1].toLowerCase();
            } catch(e) {
                r._linkError = 'AudiobooksBee: ' + e.message;
                console.warn('[AudiobooksBee] post not read:', e.message);
            }
        }));
    }

    return results;
}

function mapAudiobooksBeeResults(results) {
    return results.map(r => ({
        title:       r.title,
        author:      r.author || '',
        year:        '',
        format:      r.format || '',
        filesize:    0,
        language:    '',
        source:      'AudiobooksBee',
        downloadUrl: r.downloadUrl,
        detailUrl:   r.detailUrl,
        coverUrl:    r.coverUrl || '',
    }));
}

// Per-source routes return their results unchanged.
const okR = async (env, source, results) => ok({ source, results });

// ── Z-Library (your own account, via its app API) ───────────────────────────
// Domains rotate; the first that answers the login wins. Downloads count against the account's daily
// limit, so /dl/zlib resolves a book's file link only when the user clicks it, never for every result.
const ZLIB_DOMAINS = ['https://z-library.sk', 'https://1lib.sk', 'https://z-lib.gd', 'https://z-lib.gl', 'https://libb.la', 'https://zlib.li'];
const ZLIB_SESSION_MS = 6 * 3600 * 1000;
let zlibSession = null; // { domain, cookie, at }
let zlibError = '';
// Z-Library's domains sit behind DiamWall, a bot check with an "I'm not a robot" box. Like Anna's Archive, a
// person passes it once in the server's browser (Settings, verification view); RaveBSD never solves it itself.
const isDiamWall = t => /DiamWall/.test(t);
let zlibWall = ''; // the domain whose check is waiting for a person
export const zlibStatus = () => ({ error: zlibError, needsVerify: !!zlibWall });
// The domain whose wall was seen, else the first that answers at all (some never do).
export async function zlibVerifyUrl() {
    // The wall answers with a 307 to itself, so redirects are not followed (fetch would loop).
    if (!zlibWall) zlibWall = await Promise.any((await orderedMirrors('zlibrary', ZLIB_DOMAINS)).map(d => get(d + '/', 6000, {}, { redirect: 'manual' }).then(() => d))).catch(() => '');
    return (zlibWall || ZLIB_DOMAINS[0]) + '/s/dune';
}
export const zlibPageState = html => isDiamWall(html) ? 'captcha' : html.includes('<z-bookcard') ? 'solved' : 'loading';
export async function zlibRecheck() {
    const t0 = Date.now();
    const html = await browserGet(await zlibVerifyUrl(), { timeoutMs: 15000, isReady: t => t.includes('<z-bookcard') || (isDiamWall(t) && Date.now() - t0 > 8000) });
    const solved = !!html && !isDiamWall(html);
    if (solved) { zlibWall = ''; zlibSession = null; }
    return solved;
}
const wallError = d => { zlibWall = d; zlibError = 'Z-Library wants proof you are a person'; return Object.assign(new Error(zlibError), { wall: true }); };
const zlibConfigured = () => !!(creds.zlib && creds.zlib.email && creds.zlib.password);

async function zlibCall(domain, path, form, cookie, method = 'POST') {
    const type = method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {};
    const body = method === 'POST' ? { body: form.toString() } : {};
    // The wall answers with a 307 to itself, so redirects are not followed.
    const host = domain.replace(/^https:\/\//, ''), t0 = Date.now();
    let text;
    try {
        const res = await get(domain + path, 15000, { ...type, ...(cookie ? { Cookie: cookie } : {}) }, { method, ...body, redirect: 'manual' });
        text = await res.text();
    } catch (e) { noteHost(host, false, 0, String(e.message).slice(0, 80)); throw e; } // dead domains drop down the list
    noteHost(host, true, Date.now() - t0);
    if (!isDiamWall(text)) return JSON.parse(text);
    // Walled: ask from inside the server's browser, which carries a check the user already passed.
    const b = await browserFetch(domain, path, { method, headers: type, credentials: 'include', ...body }, isDiamWall, cookie);
    if (!b || isDiamWall(b.text)) throw wallError(domain);
    if (zlibWall === domain) zlibWall = '';
    return JSON.parse(b.text);
}

async function zlibLogin() {
    const c = creds.zlib;
    const domains = c.domain ? [c.domain.replace(/\/+$/, '')] : await orderedMirrors('zlibrary', ZLIB_DOMAINS);
    for (const d of domains) {
        try {
            const j = await zlibCall(d, '/eapi/user/login', new URLSearchParams({ email: c.email, password: c.password }));
            if (j && j.success && j.user) {
                zlibError = '';
                return (zlibSession = { domain: d, cookie: `remix_userid=${j.user.id}; remix_userkey=${j.user.remix_userkey}`, at: Date.now() });
            }
            if (j && j.error) { zlibError = String(j.error).slice(0, 120); return null; } // bad login: other domains will say the same
        } catch (e) { if (e.wall) return null; /* else domain down, try the next */ }
    }
    zlibError = 'No Z-Library domain reachable';
    return null;
}

async function zlibEnsureSession() {
    if (zlibSession && Date.now() - zlibSession.at < ZLIB_SESSION_MS) return zlibSession;
    return zlibLogin();
}

// No account: the site's own search page in the background browser (its proof-of-work script runs by
// itself). Same cards a visitor sees; downloads then need the site's guest quota or a login.
export function parseZlibCards(html, domain) {
    const out = [];
    const cardRe = /<z-bookcard\s([^>]*)>([\s\S]*?)<\/z-bookcard>/g;
    let m;
    while ((m = cardRe.exec(html))) {
        const attr = n => ((m[1].match(new RegExp('\\b' + n + '="([^"]*)"')) || [])[1] || '');
        const slot = n => strip((m[2].match(new RegExp('<div slot="' + n + '">([\\s\\S]*?)</div>')) || [])[1] || '');
        const title = slot('title');
        if (!title || !attr('href') || attr('deleted') === '1') continue;
        const size = attr('filesize').match(/([\d.]+)\s*(KB|MB|GB)/i);
        out.push({
            title, author: slot('author'), year: attr('year'), language: attr('language'),
            format: attr('extension').toLowerCase(), filesize: size ? parseFilesizeBytes(size[1], size[2].toUpperCase()) : 0,
            source: 'Z-Library', downloadUrl: domain + attr('href'),
            ...(attr('download') ? { directUrl: domain + attr('download') } : {}),
            coverUrl: (isHttpUrl((m[2].match(/<img data-src="([^"]+)"/) || [])[1]) ? m[2].match(/<img data-src="([^"]+)"/)[1] : ''),
        });
    }
    return out;
}

async function searchZlibraryGuest(query) {
    for (const d of (await orderedMirrors('zlibrary', ZLIB_DOMAINS)).slice(0, 3)) {
        // The wall can also wave a browser through after a few seconds, so it only counts once it has stayed up.
        const t0 = Date.now();
        const html = await browserGet(`${d}/s/${encodeURIComponent(query)}`, { timeoutMs: 15000, isReady: h => h.includes('<z-bookcard') || (isDiamWall(h) && Date.now() - t0 > 8000) });
        if (html && isDiamWall(html)) { wallError(d); break; }
        if (html) { if (zlibWall === d) zlibWall = ''; return parseZlibCards(html, d).slice(0, 50); }
    }
    return Object.assign([], { unavailable: true });
}

async function searchZlibrary(query, mode) {
    if (mode === 'audiobooks') return [];
    if (!zlibConfigured()) return searchZlibraryGuest(query);
    const unavailable = () => Object.assign([], { unavailable: true });
    const run = async s => zlibCall(s.domain, '/eapi/book/search', new URLSearchParams({ message: query, limit: '50', page: '1' }), s.cookie);
    try {
        let s = await zlibEnsureSession();
        if (!s) return zlibWall ? unavailable() : searchZlibraryGuest(query);
        let j = await run(s);
        if (!j || !j.success) { // session expired or revoked: log in once more
            zlibSession = null;
            s = await zlibLogin();
            if (!s) return zlibWall ? unavailable() : searchZlibraryGuest(query);
            j = await run(s);
        }
        if (!j || !Array.isArray(j.books)) return searchZlibraryGuest(query);
        return j.books.map(b => ({
            title:       strip(b.title),
            author:      strip(b.author),
            year:        b.year ? String(b.year) : '',
            language:    b.language || '',
            format:      String(b.extension || '').toLowerCase(),
            filesize:    Number(b.filesize) || 0,
            source:      'Z-Library',
            downloadUrl: s.domain + (b.href || ''),
            directUrl:   `/dl/zlib?id=${encodeURIComponent(b.id)}&hash=${encodeURIComponent(b.hash)}`,
            coverUrl:    isHttpUrl(b.cover) ? b.cover : '',
        })).filter(r => r.title);
    } catch (e) { return searchZlibraryGuest(query); }
}

// The file link for one book; counts against the account's daily limit. Throws with a readable message.
export async function zlibFileLink(id, hash) {
    if (!/^\d+$/.test(id) || !/^[a-z0-9]+$/i.test(hash) || !zlibConfigured()) throw new Error('Z-Library is not set up');
    const s = await zlibEnsureSession();
    if (!s) throw new Error('Z-Library login failed: ' + zlibError);
    const j = await zlibCall(s.domain, `/eapi/book/${id}/${hash}/file`, null, s.cookie, 'GET');
    const link = j && j.file && j.file.downloadLink;
    if (!isHttpUrl(link)) throw new Error((j && j.error) ? String(j.error).slice(0, 160) : 'No download link (daily limit reached?)');
    return link;
}
async function zlibDownload(id, hash) {
    try {
        const link = await zlibFileLink(id, hash);
        return new Response(null, { status: 302, headers: { Location: link, 'Referrer-Policy': 'no-referrer' } });
    } catch (e) { return err(e.message || 'Z-Library request failed', 502); }
}

// ── Torrent files ───────────────────────────────────────────────────────────
// For a resolved magnet result, fetches its .torrent from public torrent caches on request and passes it
// through. RaveBSD does not store it. Not every torrent is cached, so this can answer 404.
const torrentCaches = hash => [`https://itorrents.org/torrent/${hash}.torrent`, `https://itorrents.net/torrent/${hash}.torrent`];

async function torrentFile(id) {
    if (resultStore.has(id) && !resultStore.get(id).infoHash) await resolveOne(id); // AudiobookBay: read when asked
    const r = resultStore.get(id);
    const hash = String((r && r.infoHash) || '').toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(hash)) return err('No torrent information for this result', 404);
    // One a search plugin handed over is passed on as it is (it may carry a private tracker's passkey: yours).
    const own = storedTorrent(hash);
    if (own) return new Response(own, { headers: { 'Content-Type': 'application/x-bittorrent', 'Content-Disposition': `attachment; filename="${hash}.torrent"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    for (const url of torrentCaches(hash)) {
        try {
            const res = await get(url, 20000);
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            // A real .torrent is a bencoded dictionary, which starts with "d". Anything else is an error page.
            if (bytes.length < 50 || bytes.length > 5e6 || bytes[0] !== 0x64) continue;
            const name = String(r.title || '').replace(/[^\w .()-]+/g, '').trim().slice(0, 80) || hash;
            return new Response(bytes, { headers: {
                'Content-Type': 'application/x-bittorrent',
                'Content-Disposition': `attachment; filename="${name}.torrent"`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            } });
        } catch (e) { /* try the next cache */ }
    }
    return err('No cached torrent file was found for this result. Use the magnet link instead.', 404);
}

// ── Mobilism (your own forum account) ───────────────────────────────────────
// phpBB forum: search is members-only. Results are topic links, no direct file (the Forum badge in the UI).
const MOBILISM_BASE = 'https://forum.mobilism.org';
const MOBILISM_FORUMS = {
    audiobooks: [124],
    ebooks: [1285, 122, 1345, 1328, 545, 1346, 892, 126, 1292, 1340, 1293, 1294, 121, 1295],
};
const MOBILISM_SESSION_MS = 3600 * 1000;
let mobilismSession = null; // { cookie, at }
let mobilismError = '';
export const mobilismStatus = () => ({ error: mobilismError });
const mobilismConfigured = () => !!(creds.mobilism && creds.mobilism.username && creds.mobilism.password);

// Folds a response's Set-Cookie headers into a cookie string.
function mergeCookies(prev, res) {
    const jar = new Map((prev ? prev.split('; ') : []).filter(Boolean).map(p => [p.split('=')[0], p]));
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
        const pair = c.split(';')[0];
        jar.set(pair.split('=')[0], pair);
    }
    return [...jar.values()].join('; ');
}

async function mobilismLogin() {
    const c = creds.mobilism;
    try {
        const page = await get(`${MOBILISM_BASE}/ucp.php?mode=login`, 15000);
        let cookie = mergeCookies('', page);
        const html = await page.text();
        const sid = (html.match(/name="sid" value="([a-f0-9]+)"/) || [])[1];
        // ponytail: Cloudflare's check refuses this server outright; going through the background browser
        // (as Z-Library does) would get past it if Mobilism keeps it on.
        if (!sid) { mobilismError = /Just a moment|cf-chl|challenge-platform/i.test(html) ? 'Mobilism is behind a bot check that refuses this server' : 'Login page not recognised'; return null; }
        const res = await get(`${MOBILISM_BASE}/ucp.php?mode=login&sid=${sid}`, 15000,
            { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
            { method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: c.username, password: c.password, login: 'Login', redirect: 'index.php', sid, autologin: 'on' }).toString() });
        cookie = mergeCookies(cookie, res);
        // phpBB sets the user-id cookie (..._u) to a real id on success, and leaves it at 1 (guest) on failure.
        const uid = (cookie.match(/_u=(\d+)/) || [])[1];
        if (!uid || uid === '1') {
            const err = ((await res.text()).match(/class="error"[^>]*>([\s\S]*?)<\/(?:div|p)>/) || [])[1];
            mobilismError = strip(err || 'Login failed').slice(0, 140);
            return null;
        }
        mobilismError = '';
        return (mobilismSession = { cookie, at: Date.now() });
    } catch (e) { mobilismError = 'Mobilism unreachable'; return null; }
}

export function parseMobilismResults(html) {
    const out = [], seen = new Set();
    const tagRe = /<a\s[^>]*class="topictitle"[^>]*>([^<]+)<\/a>/g;
    let m;
    while ((m = tagRe.exec(html))) {
        const href = (m[0].match(/href="([^"]+)"/) || [])[1] || '';
        const ids = href.match(/[?&;]f=(\d+)(?:&amp;|&)t=(\d+)/) || href.match(/[?&;]t=(\d+)/) && [null, '', href.match(/[?&;]t=(\d+)/)[1]];
        if (!ids || seen.has(ids[2])) continue;
        seen.add(ids[2]);
        const raw = strip(m[1]);
        // Uploaders tag the format at the end of the title, e.g. "... (.M4B)"
        const f = raw.match(/\s*\(\.([A-Za-z0-9/+, ]+)\)\s*$/);
        const topicUrl = `${MOBILISM_BASE}/viewtopic.php?${ids[1] ? `f=${ids[1]}&` : ''}t=${ids[2]}`;
        out.push({
            title: f ? raw.slice(0, f.index).trim() : raw, author: '', year: '',
            format: f ? f[1].trim().toLowerCase() : '', filesize: 0, language: '',
            source: 'Mobilism', topicUrl, downloadUrl: topicUrl, coverUrl: '',
        });
    }
    return out;
}

async function searchMobilism(query, mode) {
    if (!mobilismConfigured()) return [];
    const forums = MOBILISM_FORUMS[mode];
    if (!forums) return [];
    const run = async s => {
        const qs = new URLSearchParams({ keywords: query, terms: 'all', sr: 'topics', sf: 'titleonly' });
        forums.forEach(f => qs.append('fid[]', String(f)));
        const res = await get(`${MOBILISM_BASE}/search.php?${qs}`, 20000, { Cookie: s.cookie });
        return res.text();
    };
    try {
        let s = mobilismSession && Date.now() - mobilismSession.at < MOBILISM_SESSION_MS ? mobilismSession : await mobilismLogin();
        if (!s) throw new SourceError('Mobilism login failed: ' + (mobilismError || 'no reason given'));
        let html = await run(s);
        if (/not permitted to use the search system/i.test(html)) { // session expired
            mobilismSession = null;
            s = await mobilismLogin();
            if (!s) throw new SourceError('Mobilism login failed: ' + (mobilismError || 'no reason given'));
            html = await run(s);
        }
        if (/cannot make another search so soon/i.test(html)) throw new SourceError('Mobilism: searched too soon after the last search (its flood limit)');
        return parseMobilismResults(html).slice(0, 25);
    } catch (e) { throw e instanceof SourceError ? e : new SourceError('Mobilism could not be reached: ' + e.message); }
}

// ── Drop-in scrapers ─────────────────────────────────────────────────────────
// Files in src/scrapers/ and SCRAPERS_DIR (see src/scrapers.js). Each gets the same helpers the built-in
// sources use, and its results are cleaned up here so a scraper cannot hand the page or the downloader
// anything a built-in source could not.
const str = (v, max) => (v == null ? '' : Array.isArray(v) ? v.filter(Boolean).join(', ') : String(v)).trim().slice(0, max);
export function scraperCtx(s, mode) {
    const ms = o => Math.min(s.timeout || 20e3, (o && o.ms) || 10e3);
    // json() and text() try again like the built-in sources (fetchText); get() is one plain request.
    const opts = o => ({ ms: ms(o), budget: Math.max(ms(o), Math.min(s.timeout || 20e3, 26e3)), tries: o.tries || 3, headers: o.headers || {}, init: o.init || {} });
    return {
        mode,
        get: (url, o = {}) => get(url, ms(o), o.headers || {}, o.init || {}),
        json: (url, o = {}) => fetchJson(url, opts(o)),
        async text(url, o = {}) { return (await fetchText(url, { ...opts(o), ...(o.check ? { check: o.check } : {}) })).text; },
        strip, lengthText, parseSize: parseFilesizeBytes,
        log: (...a) => console.log(`[${s.id}]`, ...a),
    };
}
// Whatever came back becomes plain results: known fields in their expected types, the scraper's name as the
// source, and the scraper's id so its resolve() can be found later. Extra fields stay for that resolve().
export function normalizeScraped(s, list) {
    if (!Array.isArray(list)) return [];
    return list.filter(r => r && typeof r === 'object' && r.title).slice(0, 60).map(r => {
        const out = { ...r };
        delete out.id; delete out._mode; delete out._resolved; delete out.kind;
        return Object.assign(out, {
            title: str(r.title, 300), author: str(r.author, 300), year: str(r.year, 10), language: str(r.language, 40), length: str(r.length, 30),
            format: str(r.format, 10).toLowerCase().replace(/^\./, ''), filesize: Math.max(0, Number(r.filesize) || 0),
            source: s.name, _scraper: s.id, aside: s.aside ? 'source' : '',
        });
    });
}
// extra: { timeLimit, partial } for qBittorrent plugins on the page (see runFullSearch).
function runScraper(s, q, mode, extra) {
    const ctx = Object.assign(scraperCtx(s, mode), extra || {});
    if (extra && extra.partial) ctx.partial = list => extra.partial(normalizeScraped(s, list));
    // A failure is logged once, with its reason, where every source's is (runFullSearch's report).
    return Promise.resolve().then(() => s.search(q, ctx)).then(list => normalizeScraped(s, list));
}
async function resolveScraped(r, mode) {
    const s = getScraper(r._scraper);
    if (!s || !s.resolve) return;
    try {
        const done = await withDeadline(Promise.resolve().then(() => s.resolve(r, scraperCtx(s, mode))).then(() => true), RESOLVE_DEADLINE_MS, false);
        if (!done) throw new Error(`no answer in ${RESOLVE_DEADLINE_MS / 1000} s`);
        delete r._linkError;
    } catch (e) { r._linkError = `${s.name}: ${(e && e.message) || e}`; console.warn(`[${s.id}] resolve failed: ${(e && e.message) || e}`); }
    cleanLinks(r);
    r.filesize = Math.max(0, Number(r.filesize) || 0);
    r.format = str(r.format, 10).toLowerCase().replace(/^\./, '');
    r.length = str(r.length, 30);
}

// ── Merge, rank, deduplicate ────────────────────────────────────────────────

// Result ids and the server-side store let the page ask for one result's direct link later
// (/resolve) without ever sending a URL for the server to fetch.
const resultStore = new Map();
const RESULT_STORE_MAX = 5000;
export const getResult = id => resultStore.get(id);
// server.js adds what it knows about each result (link type, whether it is on the shelf, where it would be filed).
let decorate = r => r;
export const setResultDecorator = fn => { decorate = fn; };
// Sources the owner switched off in Settings never run.
let sourcesOff = new Set();
export const setSourcesOff = list => { sourcesOff = new Set(list || []); };
// "Include general torrent search": qBittorrent plugins that only list "all" join every search.
let generalSearch = false;
export const setGeneralSearch = on => { generalSearch = !!on; };
// Tabs you assigned to a plugin by hand (Libraries): { id: [modes] }. They replace its categories and the switch above.
let pluginTabs = {};
export const setPluginTabs = map => { pluginTabs = map && typeof map === 'object' ? map : {}; };
const scrapersIn = (mode, general = generalSearch) => [...scrapersFor(mode, { general }).filter(s => !(s.qbt && pluginTabs[s.id])),
    ...Object.keys(pluginTabs).map(getScraper).filter(s => s && s.qbt && pluginTabs[s.id].includes(mode))];
// While the VPN tunnel is down (and Settings say to stop), searches answer with this message instead.
let searchBlocked = () => '';
export const setSearchGate = fn => { searchBlocked = fn; };
// Sources whose real file link is found later through /resolve.
// How each source did in its most recent search: ok, unavailable, error or timeout. Shown in Settings.
export const sourceHealth = {};
// A source that fails search after search gets a notice in the app (src/notices.js) with its last reason, so it can
// be switched off or fixed; it is never switched off by itself, and the notice goes once it answers again.
export const FAIL_NOTICE_AFTER = 3;
const failStreak = {};
export function noteOutcome(name, bad, reason) {
    if (!bad) { if (failStreak[name]) { failStreak[name] = 0; notices.clear('source:' + name); } return; }
    const n = failStreak[name] = (failStreak[name] || 0) + 1;
    if (n >= FAIL_NOTICE_AFTER) notices.set('source:' + name, { kind: 'source', source: name, streak: n, text: reason || 'it gave no reason', href: '/admin#libraries' });
}
// A source switched off from its notice starts counting again from nothing.
export const resetStreak = name => { failStreak[name] = 0; };
export const RESOLVABLE = new Set(['Library Genesis', "Anna's Archive", 'RoyalLib', 'Internet Archive', 'AudiobookBay', 'AudiobooksBee']);
// Drop-in scrapers with a resolve() find their file links later too.
export const canResolve = r => RESOLVABLE.has(r.source) || !!(r._scraper && (getScraper(r._scraper) || {}).resolve);
let idSeq = 0;
// Links from a library's page or API become the page's links and the server's downloads: web addresses only.
const cleanLinks = r => { for (const k of ['pageUrl', 'downloadUrl', 'detailUrl', 'directUrl', 'coverUrl', 'topicUrl']) if (r[k] && !isHttpUrl(r[k]) && !String(r[k]).startsWith('/dl/')) delete r[k]; };
export const registerResult = (r, mode) => {
    cleanLinks(r);
    if (!r.id) r.id = Date.now().toString(36) + (idSeq++).toString(36);
    if (mode) r._mode = mode;
    resultStore.delete(r.id);
    resultStore.set(r.id, r);
    if (resultStore.size > RESULT_STORE_MAX) resultStore.delete(resultStore.keys().next().value);
};

// Direct downloads first, then magnets, then the rest; score decides within each tier.
const linkTier = r => (r.directUrl ? 2 : r.magnet ? 1 : 0);
// Audiobook searches put AudiobookBay above everything else (its torrents are the best audiobook source).
const rankTier = (r, mode) => (mode === 'audiobooks' && r.source === 'AudiobookBay' ? 3 : linkTier(r));

// Within each group of equally relevant results with the same link tier, take one result per source in turn
// (each source keeps its own score order), so one source cannot fill the first page. Relevance always comes
// first: an unrelated book with a direct link never jumps ahead of a real match.
export function interleaveGroups(sorted, keyOf) {
    const out = [];
    for (let i = 0; i < sorted.length;) {
        const k = keyOf(sorted[i]);
        let j = i;
        while (j < sorted.length && keyOf(sorted[j]) === k) j++;
        const queues = new Map();
        for (const r of sorted.slice(i, j)) { if (!queues.has(r.source)) queues.set(r.source, []); queues.get(r.source).push(r); }
        const lists = [...queues.values()];
        for (let n = 0; lists.some(l => n < l.length); n++) for (const l of lists) if (n < l.length) out.push(l[n]);
        i = j;
    }
    return out;
}

// Advanced search filters. Results with no year or format are kept, they may just not say.
const keepResult = (r, o) =>
    (!o.formats.length || !r.format || o.formats.includes(String(r.format).toLowerCase().replace(/^\./, '')))
    && (!o.yearFrom || !(parseInt(r.year) > 0) || (parseInt(r.year) >= o.yearFrom && parseInt(r.year) <= o.yearTo))
    && (!o.lang || !r.language || langOf(r.language) === langOf(o.lang));
// Sources say a language as "English", "en" or "eng"; all of them mean the same here.
export const LANGS = { en: 'english|eng', es: 'spanish|spa|español|espanol', fr: 'french|fra|fre|français|francais', de: 'german|deu|ger|deutsch',
    it: 'italian|ita|italiano', pt: 'portuguese|por|português|portugues', ru: 'russian|rus|русский', ja: 'japanese|jpn|日本語', zh: 'chinese|zho|chi|中文', nl: 'dutch|nld|dut', pl: 'polish|pol' };
export const langOf = l => { const s = String(l).trim().toLowerCase(); for (const [k, v] of Object.entries(LANGS)) if (s === k || s.startsWith(k + '-') || v.split('|').includes(s)) return k; return s; };

export function parseOpts(url) {
    const list = k => (url.searchParams.get(k) || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    const y = (url.searchParams.get('year') || '').match(/^\s*(\d{4})(?:\s*-\s*(\d{4}))?\s*$/);
    const lang = (url.searchParams.get('lang') || '').trim().toLowerCase().replace(/[^a-z]/g, '').slice(0, 20);
    const title = (url.searchParams.get('q') && url.searchParams.get('title') || '').trim().slice(0, 300);
    // general: the search page's "All-category plugins" switch (1 or 0); null when not sent (the server's default).
    const general = url.searchParams.has('general') ? url.searchParams.get('general') === '1' : null;
    return { formats: list('formats'), sources: list('sources'), yearFrom: y ? +y[1] : 0, yearTo: y ? +(y[2] || y[1]) : 0, lang, title, general };
}

function mergeAndRank(all, query, mode, opts) {
    if (opts) all = all.filter(r => keepResult(r, opts));
    const isbn = isIsbnQuery(query);
    const phrase = fold(query);
    all.forEach(r => {
        r._score = scoreResult(r, query);
        r._band = isbn ? 3 : relevanceBand(r, query);
        // A torrent also matches by its own release name (the title read from it can come out short).
        if (!isbn && r.release && r._band < 3) r._band = Math.max(r._band, Math.min(3, relevanceBand({ ...r, title: r.release }, query)));
        // With the author's name in the search, the title is judged against the rest of it.
        const p = r._band === 3 ? (opts && opts.title ? fold(opts.title) : withoutAuthor(r, query)) || phrase : phrase;
        // The search as a whole phrase in the title beats having all the words scattered about.
        if (r._band === 3 && p && fold(r.title).includes(p)) r._band = 4;
        // And a title that is exactly the search (ignoring a series prefix or subtitle) beats both.
        if (r._band === 4 && fold(String(r.title).replace(/^.*·\s*/, '').replace(/\s*[:(\[].*$/, '')) === p) r._band = 5;
    });
    // "Other results" (a drop-down on the page, below the real ones): results that share no word with the search,
    // and sources that always go there (aside: 'source', e.g. Internet Archive). They never count as a best match.
    all.forEach(r => { r.aside = r.aside === 'source' ? 'source' : r._band === 0 ? 'unrelated' : ''; });
    const order = list => interleaveGroups(list.sort((a, b) => b._band - a._band || rankTier(b, mode) - rankTier(a, mode) || b._score - a._score),
        r => r._band + '|' + rankTier(r, mode));
    const pool = [...order(all.filter(r => !r.aside)), ...order(all.filter(r => r.aside))];
    const seen = new Set();
    const out = pool.filter(r => {
        // Source and format are part of the key so other sources and formats of the same book stay visible.
        // Torrents from qBittorrent plugins differ by release (1080p, DVDRip...): their own name is part of the key.
        // The same torrent from two plugins (same info hash) shows once.
        const key = ((r.title||'') + '|' + (r.author||'') + '|' + (r.source||'') + '|' + (r.format||'') + (r.release ? '|' + r.release : '')).toLowerCase().replace(/\s+/g,' ').trim();
        const hash = r.infoHash ? 'btih:' + String(r.infoHash).toLowerCase() : '';
        if (seen.has(key) || (hash && seen.has(hash))) return false;
        seen.add(key); if (hash) seen.add(hash);
        return true;
    });
    out.forEach(r => { registerResult(r, mode); decorate(r); });
    return out;
}

// LibGen download keys expire, so a download asks for a fresh one just before it starts.
// skip: mirror origins whose link just failed. Their 500s come and go one mirror at a time.
export async function freshLibgenLink(md5, skip = []) {
    if (!/^[a-f0-9]{32}$/i.test(md5 || '')) return '';
    const t = { md5 };
    await resolveLibgenLinks([t], 1, skip);
    return t.directUrl || '';
}

// Finds one result's direct link. The page calls this for each result through /resolve.
const resolving = new Map();
export async function resolveOne(id) {
    const r = resultStore.get(id);
    if (!r) return null;
    if (r.directUrl || r.magnet) return decorate(r); // fresh shelf marks, job and naming, not the search's
    if (!resolving.has(id)) {
        resolving.set(id, (async () => {
            const mode = r._mode || 'ebooks';
            if (r._scraper) await resolveScraped(r, mode);
            else switch (r.source) {
                case 'Library Genesis': if (r.md5) await resolveLibgenLinks([r], 1); break;
                case "Anna's Archive": // most Anna's files are also on LibGen, which has instant links
                    if (r.md5) {
                        const t = { md5: r.md5 }; await resolveLibgenLinks([t], 1);
                        if (t.directUrl) { r.directUrl = t.directUrl; r.directFrom = 'LibGen'; delete r._linkError; }
                        else r._linkError = t._linkError || "this file is not on LibGen (open it on Anna's Archive)";
                    }
                    break;
                case 'RoyalLib': await resolveRoyalLibLinks([r], 1); break;
                case 'Internet Archive': await resolveArchiveLinks([r], mode, 1); break;
                case 'AudiobookBay':
                    try { applyAbbPost(r, await readAbbPost(r)); }
                    catch (e) { r._linkError = 'AudiobookBay: ' + e.message; console.warn(`[AudiobookBay] post not read: ${e.message}`); }
                    break;
                case 'AudiobooksBee': {
                    const raw = { ...r, detailUrl: r.detailUrl };
                    if (raw.detailUrl) {
                        await resolveAudiobooksBeeLinks([raw], 1);
                        if (raw.downloadUrl) { r.downloadUrl = raw.downloadUrl; if (raw.format) r.format = raw.format; }
                        if (raw._linkError) r._linkError = raw._linkError; else delete r._linkError;
                    }
                    break;
                }
            }
        })().catch(e => { r._linkError = (e && e.message) || 'the lookup failed'; }).finally(() => resolving.delete(id)));
    }
    await resolving.get(id);
    r._resolved = true;
    return decorate(r);
}

// resolveTopN limits how many results get a direct link in non-streaming searches (each costs a request).
// A source gets SEARCH_DEADLINE_MS in all (its own tries included); a file link lookup RESOLVE_DEADLINE_MS.
const SEARCH_DEADLINE_MS = 30000;
const RESOLVE_DEADLINE_MS = 30000;

// A magnet link pasted into the search box, as a result of its own (or null when the text is not a usable magnet).
// The title is read from its name (dn=) like a plugin's release name; a magnet without a name is "Unnamed torrent"
// and takes the torrent's real name once qBittorrent has its metadata (jobs.js). Filed under the tab it was pasted in.
export function pastedMagnet(query, mode) {
    const q = String(query || '').trim();
    if (!/^magnet:\?/i.test(q)) return null;
    const hash = hexHash(q);
    if (!hash) return null;
    let p;
    try { p = new URLSearchParams(q.slice(q.indexOf('?') + 1)); } catch (e) { return null; }
    const name = String(p.get('dn') || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const { title, year } = name ? parseRelease(name) : { title: 'Unnamed torrent', year: '' };
    return {
        title, year, author: '', release: name && name !== title ? name : '',
        magnet: q, infoHash: hash, filesize: Math.max(0, Number(p.get('xl')) || 0),
        format: name ? formatOf(name, mode) : '', source: 'Pasted magnet', ...(name ? {} : { untitled: true }),
    };
}

// onProgress is optional. The streaming route passes it and receives {sources:[names]} once, then
// {done, count, status, results} each time a source finishes (results is the merged list so far).
async function runFullSearch(query, mode, resolveTopN, env, onProgress, opts) {
    opts = opts || { formats: [], sources: [], yearFrom: 0, yearTo: 0 };
    // A magnet pasted into the search box is not searched for: it is the one result.
    const pasted = pastedMagnet(query, mode);
    if (pasted) {
        registerResult(pasted, mode); decorate(pasted);
        const labels = { pasted: 'Pasted magnet' };
        if (onProgress) onProgress({ sources: ['pasted'], labels, slow: [] });
        return { results: [pasted], meta: { pasted: 1 }, labels };
    }
    const started = Date.now();
    // Each source is a named job, so adding or skipping one never shifts positions.
    // With advanced search the user can pick sources, and unchosen ones never run.
    const jobs = [];
    const add = (name, applies, run) => { if (applies && !sourcesOff.has(name) && (!opts.sources.length || opts.sources.includes(name))) jobs.push({ name, fn: run, run: run(query) }); };
    // The libraries written into this file are for books; every other tab gets only drop-in scrapers and plugins.
    const ebooks = mode === 'ebooks', audio = mode === 'audiobooks', books = ebooks || audio;
    await refreshScrapers();
    // LibGen has no audiobooks: asking it in that tab cost a request and found nothing, so it is only asked for eBooks.
    add('libgen', ebooks, q => searchLibgen(q, mode));
    add('annas', ebooks, q => searchAnnas(q, mode));
    add('archive', books, q => searchArchive(q, mode));
    add('gutenberg', ebooks, q => searchGutenberg(q, mode));
    add('openstax', ebooks, q => searchOpenStax(q, mode));
    add('libretexts', ebooks, q => searchLibreTexts(q, mode));
    add('memoryoftheworld', ebooks, q => searchMemoryOfTheWorld(q, mode));
    add('royallib', ebooks, q => searchRoyalLib(q, mode));
    add('zlibrary', ebooks, q => searchZlibrary(q, mode));
    add('mobilism', books && mobilismConfigured(), q => searchMobilism(q, mode));
    add('audiobookbay', audio, q => searchAudiobookBay(q));
    add('librivox', audio, q => searchLibriVox(q, mode));
    add('audiobooksbee', audio, q => searchAudiobooksBee(q));
    // general: the page's "All-category plugins" switch for this search (else the server's default).
    const scrapers = scrapersIn(mode, opts.general == null ? generalSearch : opts.general);
    const streaming = !!onProgress;
    // qBittorrent plugins are slow, like qBittorrent's own search. On the page they get LONG_MS and their rows show
    // as they come (partial events); everything else keeps the usual deadline.
    const slow = new Set(scrapers.filter(s => s.slow).map(s => s.id));
    const partials = {};
    for (const s of scrapers) add(s.id, true, q => runScraper(s, q, mode, streaming && s.slow ? { timeLimit: LONG_MS, partial: rows => partials[s.id] && partials[s.id](rows) } : undefined));
    // The page knows the built-in libraries' names; drop-in ones are named here.
    const labels = Object.fromEntries(scrapers.map(s => [s.id, s.name]));

    // Streaming callers (the page) get results as each source finishes and ask for direct links
    // afterwards through /resolve. Plain callers (the JSON API) wait for direct links before the reply.
    const norm = (name, v) => name === 'audiobookbay' ? mapAbbResults(v) : name === 'audiobooksbee' ? mapAudiobooksBeeResults(v) : v;
    const got = {};
    let finished = false;
    const snapshot = () => mergeAndRank([].concat(...Object.values(got).map(v => v.slice())), query, mode, opts);
    // Plain callers: a source's direct links are looked up as soon as its own search answers, so they no longer
    // wait for the slowest library. resolveAbbMagnets fills in the raw AudiobookBay objects before norm().
    const RESOLVERS = {
        libgen: rs => resolveLibgenLinks(rs, resolveTopN), royallib: rs => resolveRoyalLibLinks(rs, resolveTopN),
        archive: rs => resolveArchiveLinks(rs, mode, resolveTopN), audiobookbay: rs => resolveAbbMagnets(rs), audiobooksbee: rs => resolveAudiobooksBeeLinks(rs),
    };
    for (const s of scrapers) if (s.resolve) RESOLVERS[s.id] = rs => Promise.allSettled(rs.slice(0, resolveTopN || 8).map(r => resolveScraped(r, mode)));
    const resolveJobs = [];
    const resolveSoon = (name, v) => { if (!streaming && v.length && RESOLVERS[name]) resolveJobs.push(RESOLVERS[name](v).catch(() => {})); };

    if (onProgress) onProgress({ sources: jobs.map(j => j.name), labels, slow: jobs.filter(j => slow.has(j.name)).map(j => j.name) });
    const watched = jobs.map(j => {
        let reported = false;
        const isSlow = streaming && slow.has(j.name);
        // A running plugin's rows so far (the final answer replaces them).
        partials[j.name] = rows => {
            if (reported || finished || !rows.length) return;
            got[j.name] = rows;
            onProgress({ partial: j.name, count: rows.length, results: snapshot() });
        };
        const report = (v, count, status, error) => {
            if (reported) return;
            reported = true;
            error = error ? String(error).slice(0, 300) : '';
            sourceHealth[j.name] = { status, at: Date.now(), ms: Date.now() - started, ...(error ? { error } : {}) };
            // Every failure goes to the log with its reason (never the search words: those are not written down).
            if (status === 'error' || status === 'timeout') console.warn(`[search] ${labels[j.name] || j.name} (${mode}): ${status === 'timeout' ? 'ran out of time' : 'failed'}${error ? ': ' + error : ''}`);
            // Out of time with nothing to show counts as a failure too; out of time with rows does not.
            noteOutcome(j.name, status === 'error' || (status === 'timeout' && !count && !(got[j.name] || []).length), status === 'timeout' && !error ? 'ran out of time' : error);
            if (!streaming || finished) return;
            // A plugin stopped for time keeps the rows it showed.
            if (status !== 'timeout' || !got[j.name]) got[j.name] = norm(j.name, v);
            onProgress({ done: j.name, count: (got[j.name] || []).length, status, ...(error ? { error } : {}), results: snapshot() });
        };
        j.run.then(v => report(v, v.length, v.unavailable ? 'unavailable' : 'ok'), e => report([], 0, e && e.timeout ? 'timeout' : 'error', (e && e.message) || 'failed'));
        const limit = isSlow ? LONG_MS + 5e3 : SEARCH_DEADLINE_MS;
        // A failed source was reported just above. Its rejection ends here: a promise that rejects while nothing
        // waits on it yet (a plugin failing before the quick libraries have answered) would stop the whole server.
        return withDeadline(j.run, limit, null).then(v => {
            if (v === null) { report([], 0, 'timeout', `no answer in ${Math.round(limit / 1000)} s`); v = got[j.name] || []; }
            resolveSoon(j.name, v); return v;
        }, () => got[j.name] || []);
    });
    const byName = {};
    // The quick sources first: the second try with title words below does not wait for the plugins.
    const quick = jobs.map((j, i) => [j, i]).filter(([j]) => !(streaming && slow.has(j.name)));
    (await Promise.allSettled(quick.map(([, i]) => watched[i]))).forEach((st, k) => { byName[quick[k][0].name] = st.status === 'fulfilled' ? st.value : []; });
    // "dune frank herbert": some libraries find nothing once the author's name is in the search. Those that
    // answered empty are asked again with just the title words (advanced search's Title, or the search
    // without the top match's author).
    const titleQ = opts.title || titleWordsOf(query, [].concat(...Object.values(byName)));
    const empty = quick.map(([j]) => j).filter(j => !slow.has(j.name) && !byName[j.name].length && sourceHealth[j.name] && sourceHealth[j.name].status === 'ok');
    if (titleQ && fold(titleQ) !== fold(query) && empty.length) {
        await Promise.allSettled(empty.map(j => withDeadline(j.fn(titleQ), SEARCH_DEADLINE_MS, []).then(v => {
            if (!v.length || finished) return;
            byName[j.name] = v;
            resolveSoon(j.name, v);
            sourceHealth[j.name] = { status: 'ok', at: Date.now(), ms: Date.now() - started };
            if (streaming) { got[j.name] = norm(j.name, v); onProgress({ done: j.name, count: v.length, status: 'ok', results: snapshot() }); }
        }).catch(() => {})));
    }
    // Then whatever is still running (plugins on the page), up to LONG_MS.
    (await Promise.allSettled(watched)).forEach((st, i) => { if (!(jobs[i].name in byName)) byName[jobs[i].name] = st.status === 'fulfilled' ? st.value : []; });
    const count = n => (byName[n] || []).length;
    const meta = () => ({
        libgen: count('libgen'), annas: count('annas'), archive: count('archive'), gutenberg: count('gutenberg'),
        openstax: count('openstax'), libretexts: count('libretexts'), memoryoftheworld: count('memoryoftheworld'),
        royallib: count('royallib'), audiobookbay: count('audiobookbay'), librivox: count('librivox'),
        audiobooksbee: count('audiobooksbee'), zlibrary: count('zlibrary'), mobilism: count('mobilism'),
        ...Object.fromEntries(scrapers.map(s => [s.id, count(s.id)])),
    });

    if (streaming) {
        finished = true;
        jobs.forEach(j => { if (!got[j.name]) got[j.name] = norm(j.name, byName[j.name] || []); });
        return { results: snapshot(), meta: meta(), labels };
    }

    // The lookups started by resolveSoon get RESOLVE_DEADLINE_MS more once every search is in, as before.
    await withDeadline(Promise.allSettled(resolveJobs), RESOLVE_DEADLINE_MS, null);
    jobs.forEach(j => { got[j.name] = norm(j.name, byName[j.name] || []); });
    return { results: snapshot(), meta: meta(), labels };
}

// ── Whole answers ───────────────────────────────────────────────────────────
// Searches are never cached: every search asks every source again, so a failure never sticks.
// The whole answer (/search/all without stream, and /api/v1/search); links=direct and the libraries count are
// applied on the way out.
async function plainSearch(url, mode, query, opts, env) {
    const { results, meta, labels } = await runFullSearch(query, mode, undefined, env, undefined, opts);
    const out = { source: 'all', results, meta, labels };
    // links=direct: only results with a file link (no source pages, no magnets).
    if (url.searchParams.get('links') === 'direct') out.results = out.results.filter(r => r.directUrl);
    const names = Object.keys(out.meta || {});
    out.libraries = { answered: names.filter(n => out.meta[n] > 0).length, total: names.length };
    return ok(out);
}

// ── Router ──────────────────────────────────────────────────────────────────

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

        const url   = new URL(request.url);
        const path  = url.pathname;

        if (path === '/torrent') return torrentFile(url.searchParams.get('id') || '');

        if (path === '/resolve') {
            const r = await resolveOne(url.searchParams.get('id') || '');
            if (!r) return err('Unknown or expired result', 404);
            return ok({ id: r.id, directUrl: r.directUrl || '', magnet: r.magnet || '', infoHash: r.infoHash || '', downloadUrl: r.downloadUrl, format: r.format || '', filesize: r.filesize || 0, directFrom: r.directFrom || '', linkType: r.linkType, fileAs: r.fileAs, onShelf: r.onShelf, length: r.length || '', bitrate: r.bitrate || '', tracks: r.tracks || 0, abridged: r.abridged ?? null, narrator: r.narrator || '', author: r.author || '',
                // Why no file link could be found (the site's answer), for the page to show.
                error: r.directUrl || r.magnet ? '' : r._linkError || '' });
        }
        if (path === '/dl/zlib') return zlibDownload(url.searchParams.get('id') || '', url.searchParams.get('hash') || '');

        // q, or title and author given separately (advanced search / API callers)
        // A pasted magnet (search box) keeps its trackers, so it may be long; anything else is cut at 300 characters.
        const rawQ = (url.searchParams.get('q') || [url.searchParams.get('title'), url.searchParams.get('author')].filter(Boolean).join(' ')).trim();
        const query = rawQ.slice(0, /^magnet:\?/i.test(rawQ) ? 8000 : 300);
        const kindParam = url.searchParams.get('kind') || '', modeParam = url.searchParams.get('mode');
        const mode  = modeFrom(modeParam, kindParam);
        const opts  = parseOpts(url);

        if (!query) return err('No query provided', 400);
        const blocked = searchBlocked();
        if (blocked) return err(blocked, 503);

        try {
            if (path === '/search/libgen') {
                let results = await searchLibgen(query, mode);
                // Only the first few results get a direct link here (resolveLibgenLinks' default).
                // Resolving every result at once sent bursts of requests and made searches hang.
                if (results.length > 0) await resolveLibgenLinks(results);
                return okR(env, 'libgen', results);
            }
            if (path === '/search/royallib') {
                let results = await searchRoyalLib(query, mode);
                if (results.length > 0) await resolveRoyalLibLinks(results);
                return okR(env, 'royallib', results);
            }
            // Anna's `ext` filter has no audio values, so an audiobook search would only return ebooks.
            // Skip Anna's in audiobook mode.
            if (path === '/search/annas') {
                if (mode === 'audiobooks') return okR(env, 'annas', []);
                return okR(env, 'annas', await searchAnnas(query, mode));
            }

            if (path === '/search/archive') {
                let results = await searchArchive(query, mode);
                if (results.length > 0) await resolveArchiveLinks(results, mode);
                return okR(env, 'archive', results);
            }

            if (path === '/search/audiobookbay') {
                let results = await searchAudiobookBay(query);
                results = await resolveAbbMagnets(results);
                return okR(env, 'audiobookbay', mapAbbResults(results));
            }

            if (path === '/search/gutenberg') {
                return okR(env, 'gutenberg', await searchGutenberg(query, mode));
            }

            if (path === '/search/openstax') {
                return okR(env, 'openstax', await searchOpenStax(query, mode));
            }

            if (path === '/search/libretexts') {
                return okR(env, 'libretexts', await searchLibreTexts(query, mode));
            }

            if (path === '/search/memoryoftheworld') {
                return okR(env, 'memoryoftheworld', await searchMemoryOfTheWorld(query, mode));
            }

            if (path === '/search/librivox') {
                return okR(env, 'librivox', await searchLibriVox(query, mode));
            }

            if (path === '/search/audiobooksbee') {
                let results = await searchAudiobooksBee(query);
                results = await resolveAudiobooksBeeLinks(results);
                return okR(env, 'audiobooksbee', mapAudiobooksBeeResults(results));
            }

            if (path === '/search/zlibrary') return okR(env, 'zlibrary', await searchZlibrary(query, mode));
            if (path === '/search/mobilism') return okR(env, 'mobilism', await searchMobilism(query, mode));

            // One drop-in scraper on its own, with its file links looked up (handy while writing one).
            const one = path.match(/^\/search\/([a-z0-9]+)$/);
            if (one && one[1] !== 'all') {
                await refreshScrapers();
                const s = getScraper(one[1]);
                if (s) {
                    const m = s.kinds.includes(mode) ? mode : s.kinds[0];
                    const results = await runScraper(s, query, m);
                    results.forEach(r => registerResult(r, m));
                    if (s.resolve) await withDeadline(Promise.allSettled(results.slice(0, 8).map(r => resolveScraped(r, m))), RESOLVE_DEADLINE_MS, null);
                    results.forEach(r => { r._resolved = true; decorate(r); });
                    return okR(env, s.id, results);
                }
            }

            if (path === '/search/all') {
                // stream=1 sends one JSON object per line: progress events, then a final {final: {...}} line
                // with the full result. The page uses it to show results as each source finishes.
                if (url.searchParams.get('stream') === '1') {
                    const ts = new TransformStream();
                    const writer = ts.writable.getWriter();
                    const enc = new TextEncoder();
                    const send = o => writer.write(enc.encode(JSON.stringify(o) + '\n')).catch(() => {});
                    // A blank line every 15 s while plugins run, so proxies (a Cloudflare tunnel closes after 100 s of
                    // silence) keep the connection open. The page skips blank lines.
                    const alive = setInterval(() => writer.write(enc.encode('\n')).catch(() => {}), 15e3);
                    ctx.waitUntil((async () => {
                        try {
                            const { results, meta, labels } = await runFullSearch(query, mode, undefined, env, send, opts);
                            await send({ final: { source: 'all', results, meta, labels } });
                        } catch (e) {
                            await send({ error: String(e && e.message || e) });
                        } finally { clearInterval(alive); writer.close().catch(() => {}); }
                    })());
                    return new Response(ts.readable, { headers: Object.assign({}, CORS, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' }) });
                }

                return plainSearch(url, mode, query, opts, env);
            }

            if (path === '/api/v1/search') {
                if (!apiKeyOk(request, env)) return err('Missing or invalid X-API-Key', 401);
                return plainSearch(url, mode, query, opts, env);
            }

            return err('Unknown endpoint', 404);
        } catch(e) {
            return err('Search error: ' + e.message);
        }
    },
};

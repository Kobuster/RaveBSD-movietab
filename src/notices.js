// What the owner should hear about without reading the log. The app shows these as banners (admins only):
// a library or plugin failing search after search, a plugin that cannot be loaded, an error that stopped
// RaveBSD, and torrents or files taking space that nothing in RaveBSD follows any more.
// Kept in notices.json, so the reason RaveBSD stopped is still there after Docker has started it again.
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA, readJson, writeJson } from './config.js';

const FILE = path.join(DATA, 'notices.json');
let list = [];
try { const saved = readJson(FILE); if (saved && Array.isArray(saved.list)) list = saved.list.filter(n => n && typeof n.id === 'string'); } catch (e) { list = []; }
const bus = new EventEmitter();
const save = () => { writeJson(FILE, { list }); bus.emit('change'); };

// The fields a notice is compared on: a notice set again unchanged is not saved again.
const FIELDS = ['kind', 'title', 'text', 'source', 'streak', 'href', 'count', 'at', 'key'];
const same = (a, b) => FIELDS.every(k => (a[k] ?? null) === (b[k] ?? null));

// One notice per thing (id). Setting it again updates it. A dismissed notice stays hidden while it is set
// again (the same plugin failing once more); once cleared (it answered) and set later, it shows again.
// fields.key: what the notice is about (which torrents, say). A dismissed notice whose key changes shows again.
export function set(id, fields) {
    const had = list.find(x => x.id === id);
    const reopen = had && had.dismissed && fields.key !== undefined && fields.key !== had.key;
    const next = { at: had ? had.at : Date.now(), ...fields, id, dismissed: had ? !!had.dismissed && !reopen : false };
    if (had && same(had, next) && !!had.dismissed === next.dismissed) return;
    list = [...list.filter(x => x.id !== id), next];
    save();
}
export function clear(id) {
    if (!list.some(x => x.id === id)) return;
    list = list.filter(x => x.id !== id);
    save();
}
// Clears every notice whose id starts with prefix and is not in keep.
export function clearOthers(prefix, keep) {
    const next = list.filter(x => !x.id.startsWith(prefix) || keep.has(x.id));
    if (next.length === list.length) return;
    list = next;
    save();
}
// An error notice goes away when dismissed; the others stay hidden until they clear.
export function dismiss(id) {
    const n = list.find(x => x.id === id);
    if (!n) return false;
    if (n.kind === 'crash') { clear(id); return true; }
    if (!n.dismissed) { n.dismissed = true; save(); }
    return true;
}
export const get = id => list.find(x => x.id === id) || null;
export const active = () => list.filter(n => !n.dismissed);
export const onChange = fn => bus.on('change', fn);

// Where in RaveBSD's own code an error came from (the first stack line inside src/), for the notice.
export function whereFrom(e) {
    const m = String((e && e.stack) || '').match(/\/src\/([\w./-]+\.js):(\d+)/);
    return m ? `${m[1]}:${m[2]}` : '';
}
// An error nothing handled. stopped: RaveBSD stops after it (a thrown error); otherwise it carried on (a
// rejected promise nobody waited for). Repeats count up on the same notice.
export function problem(e, stopped) {
    const id = stopped ? 'crash' : 'unhandled';
    const had = get(id);
    const where = whereFrom(e);
    set(id, {
        kind: 'crash', at: Date.now(), count: had ? (had.count || 1) + 1 : 1,
        title: stopped ? 'RaveBSD stopped because of an error, and was started again' : 'An error went unhandled. RaveBSD kept running',
        text: String((e && e.message) || e || 'no message').slice(0, 300) + (where ? ` (in ${where})` : '')
            + (stopped ? '. Searches and direct downloads running at that moment were lost.' : ''),
    });
}

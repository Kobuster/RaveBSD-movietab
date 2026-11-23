// Some sites refuse certain VPN exits outright: the connection never opens, while every other site answers.
// AudiobookBay does this with many Mullvad exits (2026-11: one exit in five or so worked). When a source runs into
// that, RaveBSD asks Gluetun for other exits, several in a row, and keeps the first one the site answers on.
// After ROUND exits without luck it waits COOLDOWN_MS before the next round (the site may simply be down, and
// every switch cuts running torrents and searches for a few seconds), and says so in a notice.
// Nothing here runs without "Send everything through Gluetun" and a control server address.
import { settings } from './config.js';
import { vpn, checkVpn, switchExit } from './vpn.js';
import * as notices from './notices.js';

export const ROUND = 6;                 // exits tried in one round
export const COOLDOWN_MS = 15 * 60e3;   // after a round without luck
const UP_WAIT_MS = 45e3;                // how long a new exit may take to come up

// The parts that touch the network, swappable for the tests.
export const deps = {
    switchExit, checkVpn, vpn: () => vpn,
    enabled: () => !!(settings.vpn.enabled && settings.vpn.controlUrl),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now(),
};

// Codes for "the connection did not open" (as opposed to a slow or wrong answer).
const CONNECT = /^(UND_ERR_CONNECT_TIMEOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)$/;
// Does url's site refuse this exit? true: the connection did not open while a control site did (so the tunnel
// itself works). false: it answered, or the tunnel is the problem (rotating would not help).
export async function refusesExit(url, control = 'https://www.google.com/generate_204') {
    const code = async u => {
        try { await fetch(u, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(12000) }); return 'ok'; }
        catch (e) { return (e.cause && e.cause.code) || (e.name === 'TimeoutError' || e.name === 'AbortError' ? 'TIMEOUT' : 'ERR'); }
    };
    const [site, ctl] = await Promise.all([code(url), code(control)]);
    return ctl === 'ok' && (CONNECT.test(site) || site === 'TIMEOUT');
}

export const canRotate = () => deps.enabled();
const state = new Map(); // id -> { running, exhaustedAt }

// Looks for an exit `label` answers on, in the background. probe() resolves true once the site answers.
// Returns what is happening, for the failure reason the search shows: 'started', 'running', 'cooling' or 'off'.
export function findExit(id, label, probe) {
    if (!deps.enabled()) return 'off';
    const st = state.get(id) || { running: false, exhaustedAt: 0 };
    state.set(id, st);
    if (st.running) return 'running';
    if (st.exhaustedAt && deps.now() - st.exhaustedAt < COOLDOWN_MS) return 'cooling';
    st.running = true;
    st.done = (async () => {
        let n = 0;
        try {
            for (; n < ROUND; n++) {
                await deps.switchExit();
                const until = deps.now() + UP_WAIT_MS;
                while (deps.vpn().up !== true && deps.now() < until) { await deps.sleep(3000); await deps.checkVpn(); }
                if (deps.vpn().up !== true) continue;
                if (await probe().catch(() => false)) {
                    const v = deps.vpn();
                    console.warn(`[vpn] ${label} answers again after ${n + 1} exit switch${n ? 'es' : ''} (now ${[v.city, v.country].filter(Boolean).join(', ') || v.ip})`);
                    st.exhaustedAt = 0;
                    notices.set('exit:' + id, { kind: 'exit', key: String(deps.now()), title: `${label} refused the VPN exit, so RaveBSD switched to one it answers on`,
                        text: `It took ${n + 1} switch${n ? 'es' : ''}; now ${[v.city, v.country].filter(Boolean).join(', ') || v.ip}. Torrents and searches running then were cut for a few seconds.` });
                    return true;
                }
            }
            st.exhaustedAt = deps.now();
            console.warn(`[vpn] ${label} answered on none of ${ROUND} exits; trying again in ${COOLDOWN_MS / 60e3} minutes`);
            notices.set('exit:' + id, { kind: 'exit', key: String(st.exhaustedAt), title: `${label} answered on none of ${ROUND} VPN exits in a row`,
                text: `RaveBSD tries other exits again in ${COOLDOWN_MS / 60e3} minutes. The site may be down, or blocking this VPN provider as a whole.` });
            return false;
        } catch (e) {
            console.warn(`[vpn] switching exits for ${label} failed after ${n} switch${n === 1 ? '' : 'es'}: ${e.message}`);
            st.exhaustedAt = deps.now();
            return false;
        } finally { st.running = false; }
    })();
    return 'started';
}
export const pending = id => (state.get(id) || {}).done;
export const reset = () => state.clear();

// The words a search failure gets, depending on what findExit said.
export const exitWords = how => ({
    started: 'it refuses this VPN exit; RaveBSD is switching to another one, so search again in a minute',
    running: 'it refuses this VPN exit; RaveBSD is switching to another one, so search again in a minute',
    cooling: `it refused ${ROUND} VPN exits in a row; RaveBSD tries again within ${COOLDOWN_MS / 60e3} minutes`,
})[how] || '';

// Gluetun's control server: is the tunnel up, which exit and public IP, the forwarded port, switching exit.
// RaveBSD cannot route itself through Gluetun (that is network_mode in compose). When "Send everything
// through Gluetun" is on, RaveBSD checks the tunnel every minute and, if it drops and "Stop if the tunnel
// drops" is on, pauses searching and downloading until it is back.
import fs from 'node:fs';
import os from 'node:os';
import { settings } from './config.js';

export const vpn = { up: null, checkedAt: 0, ip: '', country: '', city: '', region: '', org: '', port: 0, error: '', switching: false };
let onChange = () => {};
export const onVpnChange = fn => { onChange = fn; };

// Every reconnect of Gluetun (a switched exit, its own health check, a new key) makes a new tunnel device. A torrent
// client keeps its sockets on the old one and finds no peers from then on, so whoever listens here is told about each
// new tunnel, and once after RaveBSD starts. fn resolves false when it could not do its part: asked again next check.
let onTunnel = async () => {};
export const onNewTunnel = fn => { onTunnel = fn; };
let toldTunnel = '', telling = false;
function tunnelNow() {
    const dev = Object.entries(os.networkInterfaces()).filter(([n]) => /^(tun|wg)/.test(n));
    const idx = n => { try { return fs.readFileSync(`/sys/class/net/${n}/ifindex`, 'utf8').trim(); } catch (e) { return ''; } };
    return [vpn.ip, ...dev.map(([n, a]) => `${n}#${idx(n)}=${a.map(x => x.address).join(',')}`)].join(' ');
}
async function tellTunnel() {
    const now = tunnelNow();
    if (telling || now === toldTunnel) return;
    telling = true;
    try { if (await onTunnel() !== false) toldTunnel = now; }
    catch (e) { console.warn('[vpn] ' + e.message); }
    finally { telling = false; }
}

async function call(p, init = {}) {
    const url = String(settings.vpn.controlUrl || '').replace(/\/+$/, '');
    if (!url) throw new Error('No control server address set');
    const res = await fetch(url + p, {
        ...init,
        headers: { ...(settings.vpn.apiKey ? { 'X-API-Key': settings.vpn.apiKey } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
        signal: AbortSignal.timeout(6000),
    });
    if (res.status === 401) throw new Error(settings.vpn.apiKey ? 'The control server refused the API key' : 'The control server wants an API key');
    if (!res.ok) throw new Error('The control server answered ' + res.status);
    return res.json().catch(() => ({}));
}

// RaveBSD shares Gluetun's network (network_mode: "service:gluetun"). When Gluetun's container restarts by itself,
// RaveBSD is left in the old, empty network: no site answers, Gluetun's control server on localhost never answers,
// and only restarting RaveBSD puts it into the new one. So once the control server has answered at least once (its
// address is right), LOST_CHECKS checks in a row that cannot even connect make RaveBSD exit; Docker (restart:
// unless-stopped) starts it again inside Gluetun's new network. Only in a container: elsewhere nobody would restart it.
const LOST_CHECKS = 3;
let reachedOnce = false, lostChecks = 0;
const inContainer = () => { try { return fs.existsSync('/.dockerenv') || !!process.env.BROWSER_IN_CONTAINER; } catch (e) { return false; } };

export async function checkVpn() {
    const was = vpn.up;
    try {
        const st = await call('/v1/vpn/status');
        reachedOnce = true; lostChecks = 0;
        vpn.up = st.status === 'running';
        const ip = await call('/v1/publicip/ip').catch(() => ({}));
        vpn.ip = ip.public_ip || ''; vpn.country = ip.country || ''; vpn.city = ip.city || ''; vpn.region = ip.region || ''; vpn.org = ip.organization || '';
        // Newer Gluetun uses /v1/portforward, older /v1/openvpn/portforwarded.
        const pf = await call('/v1/portforward').catch(() => call('/v1/openvpn/portforwarded').catch(() => ({})));
        vpn.port = Number(pf.port) || 0;
        vpn.error = vpn.up ? '' : 'The tunnel is ' + (st.status || 'down');
        if (vpn.up && !vpn.ip) { vpn.up = false; vpn.error = 'No public IP yet'; }
    } catch (e) {
        vpn.up = false;
        vpn.error = e.cause && e.cause.code ? 'Could not reach the control server' : e.message;
        if (e.cause && e.cause.code && reachedOnce && inContainer() && ++lostChecks >= LOST_CHECKS) {
            console.error(`Gluetun's control server has not answered ${LOST_CHECKS} times in a row (${e.cause.code}): the network RaveBSD shares with Gluetun is gone. Exiting so Docker restarts RaveBSD inside Gluetun's new network.`);
            setTimeout(() => process.exit(1), 500);
        }
    }
    vpn.checkedAt = Date.now();
    if (vpn.up) tellTunnel();
    // A switch takes the tunnel down on purpose: nobody is told it dropped (switchExit tells if it stays down).
    if (was !== vpn.up && !(vpn.switching && !vpn.up)) onChange(vpn);
    return vpn;
}

// Asks Gluetun for a new exit by restarting the VPN: it picks a random server again from its own settings (the
// countries in VPN_COUNTRIES). Resolves once the new exit is up, or after times.wait with vpn.up false. When the
// same exit comes back, it tries once more. Two asking at the same time (two clicks, or rotate.js) share one switch.
export const times = { first: 3000, poll: 1500, wait: 40e3 };
let running = null;
export function switchExit() {
    return running || (running = doSwitch().finally(() => { running = null; }));
}
async function doSwitch() {
    const before = vpn.ip, wasUp = vpn.up;
    vpn.switching = true;
    try {
        for (let n = 0; n < 2; n++) {
            await call('/v1/vpn/status', { method: 'PUT', body: JSON.stringify({ status: 'stopped' }) });
            await call('/v1/vpn/status', { method: 'PUT', body: JSON.stringify({ status: 'running' }) });
            await new Promise(r => setTimeout(r, times.first));
            const until = Date.now() + times.wait;
            while (!(await checkVpn()).up && Date.now() < until) await new Promise(r => setTimeout(r, times.poll));
            if (!vpn.up || !before || vpn.ip !== before) break;
        }
        return vpn;
    } finally {
        vpn.switching = false;
        if (wasUp !== false && vpn.up === false) onChange(vpn);
    }
}

// Searches and downloads stop only when the owner asked for it and the tunnel is known to be down.
export const vpnBlocks = () => settings.vpn.enabled && settings.vpn.stopOnDrop && vpn.up === false;

setInterval(() => { if (settings.vpn.enabled) checkVpn(); }, 60e3).unref();

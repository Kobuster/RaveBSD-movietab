// The VPN button: switchExit waits for the new exit, tries again when the same one comes back, two clicks share one
// switch, a deliberate switch is not reported as a drop, and only an admin may do it. A fake Gluetun.
// Run: node test/exit.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

let on = true, downFor = 0, stops = 0, i = 0, exits = ['1.1.1.1'], refuse = false;
const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (refuse) { res.statusCode = 401; return res.end('{}'); }
    if (req.url === '/v1/vpn/status' && req.method === 'PUT') {
        let b = ''; req.on('data', d => { b += d; });
        return req.on('end', () => { on = JSON.parse(b).status === 'running'; if (!on) stops++; else { i++; downFor = 2; } res.end('{"outcome":"ok"}'); });
    }
    if (req.url === '/v1/vpn/status') return res.end(JSON.stringify({ status: on ? 'running' : 'stopped' }));
    if (req.url === '/v1/publicip/ip') { if (downFor > 0) { downFor--; return res.end('{"public_ip":""}'); } return res.end(JSON.stringify({ public_ip: exits[Math.min(i, exits.length - 1)], city: 'City' + i, country: 'Sweden' })); }
    res.end('{}');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-exit-'));
process.env.DATA_DIR = dir;
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ setupDone: true, vpn: { enabled: true, controlUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'k' } }));
const { vpn, checkVpn, switchExit, onVpnChange, times } = await import('../src/vpn.js');
Object.assign(times, { first: 5, poll: 5, wait: 300 });
await checkVpn();
const said = []; onVpnChange(v => said.push(v.up));

exits = ['1.1.1.1', '2.2.2.2'];
let [a, b] = await Promise.all([switchExit(), switchExit()]);
assert.equal(a, b); assert.equal(stops, 1, 'two clicks, one switch');
assert.equal(vpn.up, true); assert.equal(vpn.ip, '2.2.2.2'); assert.equal(vpn.switching, false);
assert.ok(!said.includes(false), 'a switch is not a drop');
console.log('waits for the new exit, one switch at a time: ok');

stops = 0; i = 0; exits = ['2.2.2.2', '2.2.2.2', '3.3.3.3'];
await switchExit();
assert.equal(stops, 2, 'the same exit again: one more try'); assert.equal(vpn.ip, '3.3.3.3');
console.log('the same server twice is tried again: ok');

said.length = 0; i = 0; exits = ['', ''];
await switchExit();
assert.equal(vpn.up, false); assert.deepEqual(said.filter(x => x === false), [false], 'a new exit that stays down is told once');
refuse = true;
await assert.rejects(switchExit(), /refused the API key/); assert.equal(vpn.switching, false);
console.log('a server that does not come up is told: ok');

// qBittorrent is told about every new tunnel, asked again when it was away, and let go of an address that is gone.
{
    const { onNewTunnel } = await import('../src/vpn.js');
    const { rebind, pause } = await import('../src/qbit.js');
    const { settings } = await import('../src/config.js');
    const later = () => new Promise(r => setTimeout(r, 60));
    refuse = false; on = true; downFor = 0; i = 0; exits = ['4.4.4.4', '5.5.5.5'];
    let told = 0, away = true; onNewTunnel(async () => { told++; return !away; });
    await checkVpn(); await later(); assert.equal(told, 1, 'told about the first tunnel');
    away = false; await checkVpn(); await later(); assert.equal(told, 2, 'asked again when qBittorrent was away');
    await checkVpn(); await later(); assert.equal(told, 2, 'the same tunnel is not told twice');
    await switchExit(); await later(); assert.equal(told, 3, 'a new exit is a new tunnel');

    const sets = []; let addr = '10.99.0.1';
    const qb = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => {
        if (req.url.endsWith('/preferences')) return res.end(JSON.stringify({ listen_port: 6881, current_interface_address: addr }));
        if (req.url.endsWith('/setPreferences')) sets.push(JSON.parse(new URLSearchParams(b).get('json')));
        res.end('Ok.'); }); });
    await new Promise(r => qb.listen(0, '127.0.0.1', r));
    Object.assign(settings.qbit, { enabled: true, url: `http://127.0.0.1:${qb.address().port}` }); pause.ms = 1;
    assert.equal(await rebind(), true);
    assert.deepEqual(sets, [{ current_interface_address: '' }, { listen_port: 6882 }, { listen_port: 6881 }]);
    sets.length = 0; addr = '127.0.0.1'; await rebind();
    assert.deepEqual(sets, [{ listen_port: 6882 }, { listen_port: 6881 }], 'an address that exists stays pinned');
    qb.close(); qb.closeAllConnections();
    assert.equal(await rebind(), false, 'qBittorrent away');
    console.log('qBittorrent follows the tunnel: ok');
}
server.close(); server.closeAllConnections();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);

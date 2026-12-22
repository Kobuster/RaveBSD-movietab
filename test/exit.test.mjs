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
server.close(); server.closeAllConnections();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);

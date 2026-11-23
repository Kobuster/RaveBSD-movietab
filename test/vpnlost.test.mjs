// When the network RaveBSD shares with Gluetun is gone (Gluetun's container restarted by itself), RaveBSD exits so
// Docker starts it again inside the new one (vpn.js). Run: node test/vpnlost.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-vpnlost-'));
const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url.startsWith('/v1/vpn/status') ? '{"status":"running"}' : req.url.startsWith('/v1/publicip') ? '{"public_ip":"1.2.3.4"}' : '{}');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify({ setupDone: true, vpn: { enabled: true, controlUrl: `http://127.0.0.1:${port}`, apiKey: 'k' } }));
const vpnUrl = new URL('../src/vpn.js', import.meta.url).href;
const script = `
const { checkVpn, vpn } = await import(${JSON.stringify(vpnUrl)});
await checkVpn();
if (!vpn.up) { console.log('not up first'); process.exit(3); }
process.stdout.write('up\\n');
await new Promise(r => process.stdin.once('data', r)); // the parent closes the control server
for (let i = 0; i < 3; i++) await checkVpn();
await new Promise(r => setTimeout(r, 3000));
console.log('still running');
process.exit(0);`;
const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, DATA_DIR: path.join(root, 'data'), BROWSER_IN_CONTAINER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
let out = '', err = '';
child.stdout.on('data', d => { out += d; if (/up\n/.test(out) && !server.closing) { server.closing = true; server.close(); server.closeAllConnections(); setTimeout(() => child.stdin.write('go\n'), 200); } });
child.stderr.on('data', d => { err += d; });
const code = await new Promise(r => child.on('exit', r));
assert.equal(code, 1, 'exits for Docker to restart it (stdout: ' + out + ')');
assert.match(err, /network RaveBSD shares with Gluetun is gone/);
console.log('lost network restarts RaveBSD: ok');
fs.rmSync(root, { recursive: true, force: true });

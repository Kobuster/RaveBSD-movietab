// A site that refuses the VPN exit: RaveBSD switches exits until it answers, up to ROUND in a row, then waits
// COOLDOWN_MS; one round at a time; nothing at all without a VPN. Fakes for Gluetun and the site.
// Run: node test/rotate.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-rotate-'));
const rotate = await import('../src/rotate.js');
const notices = await import('../src/notices.js');

let clock = 1e12, switches = 0, enabled = true;
const exit = { up: true, city: 'Stockholm', country: 'Sweden', ip: '1.2.3.4' };
Object.assign(rotate.deps, {
    enabled: () => enabled, now: () => clock, sleep: async ms => { clock += ms; },
    switchExit: async () => { switches++; exit.up = switches % 2 === 0; clock += 3000; return exit; }, // every other exit comes up slowly
    checkVpn: async () => { exit.up = true; return exit; }, vpn: () => exit,
});
const silence = console.warn; console.warn = () => {};

// Answers on the 3rd exit.
{
    let probes = 0;
    assert.equal(rotate.findExit('abb', 'AudiobookBay', async () => ++probes >= 3), 'started');
    assert.equal(rotate.findExit('abb', 'AudiobookBay', async () => true), 'running', 'one round at a time');
    assert.equal(await rotate.pending('abb'), true);
    assert.equal(switches, 3);
    assert.match(notices.get('exit:abb').title, /switched to one it answers on/);
    console.log('switches until the site answers: ok');
}
// Never answers: ROUND switches, then a cooldown, then a new round.
{
    rotate.reset(); switches = 0;
    rotate.findExit('abb', 'AudiobookBay', async () => false);
    assert.equal(await rotate.pending('abb'), false);
    assert.equal(switches, rotate.ROUND, `stops after ${rotate.ROUND} exits`);
    assert.match(notices.get('exit:abb').title, /answered on none of/);
    assert.equal(rotate.findExit('abb', 'AudiobookBay', async () => true), 'cooling');
    assert.match(rotate.exitWords('cooling'), /tries again within 15 minutes/);
    clock += rotate.COOLDOWN_MS + 1;
    assert.equal(rotate.findExit('abb', 'AudiobookBay', async () => true), 'started', 'after the cooldown it tries again');
    await rotate.pending('abb');
    console.log('a round, a cooldown, another round: ok');
}
// No VPN: nothing happens.
{
    rotate.reset(); enabled = false; switches = 0;
    assert.equal(rotate.findExit('abb', 'AudiobookBay', async () => true), 'off');
    assert.equal(switches, 0); assert.equal(rotate.exitWords('off'), '');
    console.log('no VPN, no switching: ok');
}
console.warn = silence;
process.exit(0);

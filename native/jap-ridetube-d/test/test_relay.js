'use strict';
// Host test for relay.js (0.6.1): Fuel Log's sync through the service's internet. A real unix socket, a made-up
// bridge request, MainApp's registry in a temporary folder.   node test/test_relay.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { Relay, APPS, MAX_IN } = require('../relay.js');
const ytdjs = require('../ytd.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
const mkdirp = (d) => { if (!fs.existsSync(d)) { mkdirp(path.dirname(d)); fs.mkdirSync(d); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function t(name, fn) {
    try { await fn(); results.push('ok   ' + name); } catch (e) { results.push('FAIL ' + name + '\n' + (e.stack || e)); }
}
/** one request over the socket: the answer's line, parsed */
function ask(sock, line, o) {
    return new Promise((resolve, reject) => {
        const c = net.connect(sock);
        let buf = '';
        c.setEncoding('utf8');
        c.on('connect', () => c.write(line));
        c.on('data', (d) => {
            buf += d;
            const i = buf.indexOf('\n');
            if (i >= 0) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); }
        });
        c.on('error', reject);
        c.on('close', () => { if (o && o.closed) resolve('closed'); });
    });
}

async function main() {
    const sock = path.join(tmp, 'fuellog.sock'), asked = [], chowns = [], logs = [];
    let answer = () => ({ status: 200, body: '{"ok":true,"cursor":3}' }), uid = 23456, slow = 0;
    const r = new Relay({
        log: (l) => logs.push(l), app: 'ep_flapclean', url: 'https://crm.example/trips/api.php', sock, ua: 'jap-ridetube-d/x relay',
        uid: () => uid,
        request: async (m, u, h, b, tm) => { asked.push([m, u, h, b, tm]); if (slow) await sleep(slow); const a = answer(); if (a instanceof Error) throw a; return a; },
        chown: (p, u, g) => chowns.push([p, u, g]),
    });
    r.start();
    for (let i = 0; i < 50 && !(r.server && r.server.listening && r.owner !== undefined); i++) await sleep(10);

    await t('the socket: the app\'s uid only, 0600', async () => {
        assert.strictEqual(fs.statSync(sock).mode & 0o777, 0o600);
        assert.deepStrictEqual(chowns.pop(), [sock, 23456, 0]);
        assert.strictEqual(r.owner, 23456);
        assert.ok(logs.some((l) => /app uid 23456 only/.test(l)), logs.join(' | '));
    });

    await t('a request goes to the one address, POST, the body as JSON; the answer comes back', async () => {
        const body = { a: 'sync', key: 'k'.repeat(32), trips: [{ id: 't1' }] };
        const res = await ask(sock, JSON.stringify({ id: 7, body: JSON.stringify(body) }) + '\n');
        assert.deepStrictEqual(res, { id: 7, status: 200, body: '{"ok":true,"cursor":3}' });
        const q = asked.pop();
        assert.strictEqual(q[0], 'POST');
        assert.strictEqual(q[1], 'https://crm.example/trips/api.php');
        assert.deepStrictEqual(q[3], body, 'the body parsed (the bridge child sends it as JSON)');
        assert.strictEqual(q[2]['User-Agent'], 'jap-ridetube-d/x relay');
        assert.strictEqual(q[4], 30000);
    });

    await t('the app cannot name another address or method', async () => {
        await ask(sock, JSON.stringify({ id: 8, url: 'https://evil.example/', method: 'GET', body: { a: 'x' } }) + '\n');
        const q = asked.pop();
        assert.strictEqual(q[0], 'POST');
        assert.strictEqual(q[1], 'https://crm.example/trips/api.php');
    });

    await t('the server\'s error status comes back as it is; a failed request as an error', async () => {
        answer = () => ({ status: 502, body: 'bad gateway' });
        assert.deepStrictEqual(await ask(sock, JSON.stringify({ id: 9, body: '{}' }) + '\n'), { id: 9, status: 502, body: 'bad gateway' });
        answer = () => new Error('timeout');
        assert.deepStrictEqual(await ask(sock, JSON.stringify({ id: 10, body: '{}' }) + '\n'), { id: 10, error: 'timeout' });
        answer = () => ({ status: 200, body: '{"ok":true}' });
    });

    await t('not JSON, no object body: refused, nothing sent', async () => {
        const n = asked.length;
        assert.deepStrictEqual(await ask(sock, 'hello\n'), { id: null, error: 'not JSON' });
        assert.deepStrictEqual(await ask(sock, JSON.stringify({ id: 11, body: '[1,2]' }) + '\n'), { id: 11, error: 'body: a JSON object' });
        assert.deepStrictEqual(await ask(sock, JSON.stringify({ id: 12, body: 'nope' }) + '\n'), { id: 12, error: 'body: a JSON object' });
        assert.strictEqual(asked.length, n);
    });

    await t('a line over the limit: refused and closed', async () => {
        const res = await ask(sock, 'x'.repeat(MAX_IN + 10), { closed: true });
        assert.ok(res === 'closed' || res.error === 'request too long', JSON.stringify(res));
    });

    await t('one request at a time', async () => {
        slow = 150;
        const a = ask(sock, JSON.stringify({ id: 20, body: '{}' }) + '\n');
        await sleep(30);
        const b = await ask(sock, JSON.stringify({ id: 21, body: '{}' }) + '\n');
        assert.deepStrictEqual(b, { id: 21, error: 'busy: one request at a time' });
        assert.strictEqual((await a).status, 200);
        slow = 0;
    });

    await t('the app\'s uid not known: root only; a new uid: handed over', async () => {
        uid = null; r.lock();
        assert.deepStrictEqual(chowns.pop(), [sock, 0, 0]);
        assert.strictEqual(r.owner, 0);
        uid = 23457; r.lock();
        assert.deepStrictEqual(chowns.pop(), [sock, 23457, 0]);
        const n = chowns.length; r.lock();
        assert.strictEqual(chowns.length, n, 'applied only when it changes');
    });

    await t('close: the socket gone', async () => {
        r.close();
        assert.strictEqual(fs.existsSync(sock), false);
    });

    await t('APPS: Fuel Log\'s socket and the CRM\'s trips API', async () => {
        assert.deepStrictEqual(APPS.map((a) => [a.app, a.name, a.url]),
            [['ep_flapclean', 'fuellog.sock', 'https://crmka.ecom-course.online/tools/car-parts/trips/api.php']]);
    });

    // the daemon: the relay beside ctl.sock, locked to Fuel Log's uid from MainApp's registry, never RideTube's
    const root = path.join(tmp, 'd'), reg = path.join(root, 'oap', 'oap_12201', 'data', 'apps');
    mkdirp(reg); mkdirp(path.join(root, 'cache')); mkdirp(path.join(root, 'mainapp', 'config'));
    fs.writeFileSync(path.join(root, 'mainapp', 'config', 'base.json'), JSON.stringify({ usableUidsAndGids: { min: 20000, max: 29999 } }));
    fs.writeFileSync(path.join(reg, 'jap_ridetube.json'), JSON.stringify({ appId: 'jap_ridetube', userId: 23456 }));
    const dchowns = [], dlogs = [], sent = [];
    const d = new ytdjs.Daemon({
        ramDir: null, someip: { buildProxy: () => new Promise(() => {}) }, cacheDir: path.join(root, 'cache'), logDir: root, sock: path.join(root, 'ctl.sock'),
        oapRoot: path.join(root, 'oap'), mgrUid: process.getuid(), mainapps: [{ root: path.join(root, 'mainapp'), hmi: 'HmiMain3D' }], tickMs: 100, noSetuid: true,
        spare: false, keep: 20, accountFile: path.join(root, 'account.json'), stateDir: path.join(root, 'state'), log: (m) => dlogs.push(m),
        bridgeRequest: async (m, u, h, b) => { sent.push([m, u, b]); return { status: 200, body: '{"ok":true}' }; },
        relayChown: (p, u, g) => dchowns.push([p, u, g]),
    });
    d.lastAppUid = 23456;
    d.startRelays();
    const rs = path.join(root, 'fuellog.sock');
    for (let i = 0; i < 50 && !fs.existsSync(rs); i++) await sleep(10);
    await sleep(30);

    await t('daemon: no Fuel Log in the registry: the relay root only', async () => {
        assert.strictEqual(d.relays.length, 1);
        assert.ok(fs.existsSync(rs), 'fuellog.sock beside ctl.sock');
        assert.deepStrictEqual(dchowns.pop(), [rs, 0, 0]);
    });

    await t('daemon: Fuel Log installed: its uid; RideTube\'s uid never; one outside the app ranges never', async () => {
        fs.writeFileSync(path.join(reg, 'ep_flapclean.json'), JSON.stringify({ appId: 'ep_flapclean', userId: 23999 }));
        d.relays[0].lock();
        assert.deepStrictEqual(dchowns.pop(), [rs, 23999, 0]);
        fs.writeFileSync(path.join(reg, 'ep_flapclean.json'), JSON.stringify({ appId: 'ep_flapclean', userId: 23456 }));
        d.relays[0].lock();
        assert.deepStrictEqual(dchowns.pop(), [rs, 0, 0]);
        fs.writeFileSync(path.join(reg, 'ep_flapclean.json'), JSON.stringify({ appId: 'ep_flapclean', userId: 999 }));
        d.relays[0].lock();
        assert.strictEqual(d.relays[0].owner, 0);
        assert.strictEqual(d.appUidOf('../etc/passwd'), null);
    });

    await t('daemon: a request through the bridge, to the trips API', async () => {
        const res = await ask(rs, JSON.stringify({ id: 1, body: { a: 'sync' } }) + '\n');
        assert.deepStrictEqual(res, { id: 1, status: 200, body: '{"ok":true}' });
        assert.deepStrictEqual(sent.pop(), ['POST', 'https://crmka.ecom-course.online/tools/car-parts/trips/api.php', { a: 'sync' }]);
    });

    await t('daemon: VERSION 0.6.1, component.json the same, relay.js packaged', async () => {
        const comp = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'component.json'), 'utf8'));
        assert.strictEqual(ytdjs.VERSION, '0.6.1');
        assert.strictEqual(comp.version, '0.6.1');
        assert.ok(comp.files.some((f) => f.path === 'relay.js' && f.from === 'relay.js'), 'relay.js in component.json files');
    });

    d.relays.forEach((x) => x.close());
    try { d.timers.forEach(clearInterval); } catch (e) { /* none */ }
    console.log(results.join('\n'));
    const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
    process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });

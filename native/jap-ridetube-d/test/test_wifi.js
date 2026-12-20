'use strict';
// Host test for wifi.js (0.6.2): the car's Wi-Fi for the app. A made-up mgu-uplink: its status.json in a temp folder
// and a real unix socket that answers one JSON line a connection.   node test/test_wifi.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const W = require('../wifi.js');
const ytdjs = require('../ytd.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-'));
const dir = path.join(tmp, 'uplink'), stateFile = path.join(tmp, 'wifi.json');
fs.mkdirSync(dir);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function t(name, fn) {
    try { await fn(); results.push('ok   ' + name); } catch (e) { results.push('FAIL ' + name + '\n     ' + (e && e.stack || e)); }
}

// ---- the made-up uplink
const got = [];
let answer = (r) => ({ ok: true });
let silent = false;
const server = net.createServer((c) => {
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', (d) => {
        buf += d;
        const i = buf.indexOf('\n');
        if (i < 0) return;
        const r = JSON.parse(buf.slice(0, i));
        got.push(r);
        if (silent) return;
        c.end(JSON.stringify(answer(r)) + '\n');
    });
    c.on('error', () => {});
});
const status = (o) => fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(o));
const noStatus = () => { try { fs.unlinkSync(path.join(dir, 'status.json')); } catch (e) { /* none */ } };
const net1 = (ssid, signal, saved, current) => ({ ssid, signal, secure: true, saved: !!saved, current: !!current });
const offline = (wifi) => ({ device: null, state: 'searching', error: null, wifi: Object.assign({ enabled: true, link: 'idle', ssid: null, networks: [], saved: ['Mine', 'Hers'], scanning: false, error: null }, wifi) });
const online = () => ({ device: { kind: 'wifi', name: 'Mine' }, state: 'online', error: null,
    wifi: { enabled: true, link: 'online', ssid: 'Mine', ip: '172.20.10.2', signal: -45, freq: 2437, allow5ghz: false, networks: [net1('Mine', -40, true, true), net1('Cafe', -80)], saved: ['Mine', 'Hers'], scanning: false, error: null } });

function make(o) {
    const logs = [], evs = [];
    let now = 1000000;
    const w = new W.Wifi(Object.assign({ log: (l) => logs.push(l), emit: (e) => evs.push(e), dir, stateFile, now: () => now, reqMs: 400 }, o));
    return { w, logs, evs, at: (ms) => { now += ms; return now; }, now: () => now,
        // one round of the timer, and what it asked answered
        tick: async () => { w.tick(); for (let i = 0; i < 40 && w.busy; i++) await sleep(5); await sleep(5); } };
}

(async () => {
    await new Promise((r) => server.listen(path.join(dir, 'ctl.sock'), r));

    await t('names and passwords: the uplink\'s rules', async () => {
        assert.ok(W.ssidOk('iPhone (dmitry)') && W.ssidOk('Дом') && W.ssidOk('a'));
        assert.ok(!W.ssidOk('') && !W.ssidOk('x'.repeat(33)) && !W.ssidOk('я'.repeat(17)) && !W.ssidOk('a\nb') && !W.ssidOk(5));
        assert.ok(W.pskOk('12345678') && W.pskOk('p w#"\'~'.repeat(9)));
        assert.ok(!W.pskOk('1234567') && !W.pskOk('x'.repeat(64)) && !W.pskOk('пароль12') && !W.pskOk('1234567\n'));
        assert.deepStrictEqual([-45, -60, -61, -72, -73, undefined].map(W.bars), [3, 3, 2, 2, 1, 0]);
    });

    await t('status: nothing until asked; then the state now and on each change, not on a dBm', async () => {
        const x = make();
        status(online());
        await x.tick();
        assert.deepStrictEqual(x.evs, [], 'the app did not ask yet');
        x.w.command({ op: 'status' });
        assert.strictEqual(x.evs.length, 1);
        const s = x.evs[0];
        assert.deepStrictEqual([s.ev, s.up, s.state, s.kind, s.name, s.auto], ['wifi_state', true, 'online', 'wifi', 'Mine', true]);
        assert.deepStrictEqual([s.wifi.enabled, s.wifi.link, s.wifi.ssid, s.wifi.ip, s.wifi.bars, s.wifi.freq, s.wifi.allow5ghz], [true, 'online', 'Mine', '172.20.10.2', 3, 2437, false]);
        assert.deepStrictEqual(s.wifi.networks, [{ ssid: 'Mine', bars: 3, secure: true, saved: true, current: true }, { ssid: 'Cafe', bars: 1, secure: true, saved: false, current: false }]);
        assert.deepStrictEqual(s.wifi.saved, ['Mine', 'Hers']);
        const o = online(); o.wifi.signal = -47;
        status(o);
        await x.tick();
        assert.strictEqual(x.evs.length, 1, 'two dBm are no change');
        status(offline({}));
        await x.tick();
        assert.deepStrictEqual([x.evs.length, x.evs[1].state, x.evs[1].wifi.link], [2, 'searching', 'idle']);
        noStatus();
        await x.tick();
        assert.deepStrictEqual(x.evs[2], { ev: 'wifi_state', up: false, auto: true }, 'no uplink running');
        // a new connection hears nothing until it asks
        x.w.client(true);
        status(online());
        await x.tick();
        assert.strictEqual(x.evs.length, 3);
    });

    await t('status: a status.json that is not what it should be is cut, never passed on as it is', async () => {
        const x = make();
        const many = []; for (let i = 0; i < 40; i++) many.push(net1('n' + i, -50 - i));
        status({ device: 'x', state: 'a'.repeat(500), error: 7, wifi: { enabled: 'yes', link: {}, networks: many.concat([null, { ssid: '' }, { ssid: 'y'.repeat(40) }]), saved: ['ok', 3, ''] } });
        x.w.command({ op: 'status' });
        const s = x.evs[0];
        assert.deepStrictEqual([s.state.length, s.kind, s.error, s.wifi.enabled, s.wifi.link, s.wifi.networks.length, s.wifi.saved], [20, null, null, true, null, 20, ['ok']]);
        fs.writeFileSync(path.join(dir, 'status.json'), '{half');
        x.w.command({ op: 'status' });
        assert.strictEqual(x.evs[1].up, false);
    });

    await t('requests: each op as the uplink takes it, its answer back; refusals with the uplink\'s reason', async () => {
        const x = make();
        got.length = 0;
        await x.w.command({ op: 'scan' });
        await x.w.command({ op: 'enable', on: true });
        await x.w.command({ op: 'enable', on: false });
        await x.w.command({ op: '5ghz', on: true });
        await x.w.command({ op: 'connect', ssid: 'Mine' });
        await x.w.command({ op: 'connect', ssid: 'Cafe', psk: 'secret-pass-1' });
        await x.w.command({ op: 'connect', ssid: 'Open', psk: '' });
        await x.w.command({ op: 'forget', ssid: 'Mine' });
        assert.deepStrictEqual(got, [{ op: 'wifi-scan' }, { op: 'wifi-enable', on: true }, { op: 'wifi-enable', on: false }, { op: 'wifi-5ghz', on: true },
            { op: 'wifi-connect', ssid: 'Mine' }, { op: 'wifi-connect', ssid: 'Cafe', psk: 'secret-pass-1' }, { op: 'wifi-connect', ssid: 'Open' }, { op: 'wifi-forget', ssid: 'Mine' }]);
        assert.deepStrictEqual(x.evs.map((e) => [e.ev, e.op, e.ok]), ['scan', 'enable', 'enable', '5ghz', 'connect', 'connect', 'connect', 'forget'].map((op) => ['wifi', op, true]));
        x.evs.length = 0;
        answer = () => ({ ok: false, error: 'could not join Cafe (wrong password)' });
        await x.w.command({ op: 'connect', ssid: 'Cafe', psk: 'wrong-pass-1' });
        answer = () => ({ ok: true });
        assert.deepStrictEqual(x.evs, [{ ev: 'wifi', op: 'connect', ok: false, error: 'could not join Cafe (wrong password)' }]);
    });

    await t('requests: what is not a request never reaches the uplink', async () => {
        const x = make();
        got.length = 0;
        x.w.command({ op: 'wifi-sleep' });
        x.w.command({ op: 'prefer', kind: 'wifi' });
        x.w.command({ op: 'enable' });
        x.w.command({ op: 'enable', on: 'yes' });
        x.w.command({ op: 'connect' });
        x.w.command({ op: 'connect', ssid: 'x'.repeat(33) });
        x.w.command({ op: 'connect', ssid: 'Cafe', psk: 'short' });
        x.w.command({ op: 'connect', ssid: 'Cafe', psk: { a: 1 } });
        x.w.command({ op: 'forget', ssid: '' });
        x.w.command({});
        await sleep(30);
        assert.deepStrictEqual(got, []);
        assert.deepStrictEqual(x.evs.map((e) => [e.ok, e.op, e.error]), [[false, null, 'unknown op'], [false, null, 'unknown op'], [false, 'enable', 'on: true or false'], [false, 'enable', 'on: true or false'],
            [false, 'connect', 'bad network name'], [false, 'connect', 'bad network name'], [false, 'connect', 'the password: 8 to 63 letters, digits or signs'],
            [false, 'connect', 'the password: 8 to 63 letters, digits or signs'], [false, 'forget', 'bad network name'], [false, null, 'unknown op']]);
    });

    await t('requests: no uplink, and one that does not answer', async () => {
        const x = make({ dir: path.join(tmp, 'none') });
        await x.w.command({ op: 'scan' });
        assert.deepStrictEqual(x.evs, [{ ev: 'wifi', op: 'scan', ok: false, error: 'no uplink' }]);
        const y = make();
        silent = true;
        const t0 = Date.now();
        await y.w.command({ op: 'scan' });
        silent = false;
        assert.deepStrictEqual(y.evs, [{ ev: 'wifi', op: 'scan', ok: false, error: 'the uplink gave no answer' }]);
        assert.ok(Date.now() - t0 < 2000 && y.w.busy === 0);
    });

    await t('no password and no network name in the log', async () => {
        const x = make();
        await x.w.command({ op: 'connect', ssid: 'MyHomeNet', psk: 'TopSecret-123' });
        await x.w.command({ op: 'forget', ssid: 'MyHomeNet' });
        answer = () => ({ ok: false, error: 'could not join MyHomeNet (wrong password)' });
        await x.w.command({ op: 'connect', ssid: 'MyHomeNet', psk: 'TopSecret-123' });
        answer = () => ({ ok: true });
        status(offline({ networks: [net1('MyHomeNet', -50, true)], saved: ['MyHomeNet'] }));
        x.at(10000); await x.tick(); x.at(40000); await x.tick();
        const all = x.logs.join('\n');
        assert.ok(x.logs.length >= 4, all);
        assert.ok(all.indexOf('TopSecret') < 0 && all.indexOf('MyHomeNet') < 0, all);
    });

    await t('the search: offline with saved networks, scans after 6 s, then 15, 15, 30, 30, 60, 60 s', async () => {
        const x = make();
        got.length = 0;
        status(offline({}));
        await x.tick();
        assert.deepStrictEqual(got, [], 'not at once: the uplink has just lost its network');
        const at = [];
        let t0 = x.now();
        for (let i = 0; i < 130; i++) { x.at(2000); const n = got.length; await x.tick(); if (got.length > n) at.push((x.now() - t0) / 1000); }
        assert.ok(got.every((r) => r.op === 'wifi-scan'), JSON.stringify(got));
        assert.deepStrictEqual(at.slice(0, 7), [6, 22, 38, 68, 98, 158, 218], 'when the scans were asked (s)');
        assert.strictEqual(x.w.scans, at.length);
    });

    await t('the search: a saved network the scan saw is joined, the strongest first, the other one next', async () => {
        const x = make();
        got.length = 0;
        status(offline({ networks: [net1('Cafe', -30), net1('Hers', -70, true), net1('Mine', -50, true)] }));
        await x.tick();
        x.at(6000); await x.tick();
        assert.deepStrictEqual(got, [{ op: 'wifi-connect', ssid: 'Mine' }], 'the strongest saved one; never one that is not saved');
        x.at(2000); await x.tick();
        assert.deepStrictEqual(got.length, 2, 'still idle: the other phone');
        assert.deepStrictEqual(got[1], { op: 'wifi-connect', ssid: 'Hers' });
        x.at(2000); await x.tick(); x.at(10000); await x.tick();
        assert.strictEqual(got.length, 2, 'both tried this minute: it waits (no scan while they join)');
        x.at(10000); await x.tick();
        assert.deepStrictEqual(got[2], { op: 'wifi-scan' }, '20 s after the last join: a scan');
        x.at(40000); await x.tick();
        assert.deepStrictEqual(got[3], { op: 'wifi-connect', ssid: 'Mine' }, 'a minute later: again');
    });

    await t('the search: it waits while Wi-Fi joins, and stops once online', async () => {
        const x = make();
        got.length = 0;
        status(offline({ link: 'connecting', ssid: 'Mine', networks: [net1('Mine', -50, true)] }));
        await x.tick(); x.at(30000); await x.tick(); x.at(30000); await x.tick();
        assert.deepStrictEqual(got, [], 'the uplink is joining: left alone');
        status(offline({ link: 'connected', ssid: 'Mine' }));
        x.at(30000); await x.tick();
        assert.deepStrictEqual(got, [], 'joined, waiting for its address');
        status(online());
        x.at(30000); await x.tick(); x.at(300000); await x.tick();
        assert.deepStrictEqual(got, []);
        // offline again: from the start
        status(offline({}));
        await x.tick(); x.at(6000); await x.tick();
        assert.deepStrictEqual(got, [{ op: 'wifi-scan' }]);
    });

    await t('the search: nothing with Wi-Fi off, no saved network, CarPlay on the radio, no Wi-Fi, a scan under way', async () => {
        const cases = { off: offline({ enabled: false, link: 'off' }), none: offline({ saved: [] }), carplay: offline({ paused: 'carplay', networks: [net1('Mine', -50, true)] }),
            unavailable: offline({ link: 'unavailable', error: 'the car uses it' }), failed: offline({ link: 'failed' }), nowifi: { device: null, state: 'searching', error: null },
            scanning: offline({ scanning: true }), usb: { device: { kind: 'usb', name: 'AX88179' }, state: 'online', error: null, wifi: offline({}).wifi } };
        for (const k of Object.keys(cases)) {
            const x = make();
            got.length = 0;
            status(cases[k]);
            await x.tick();
            for (let i = 0; i < 6; i++) { x.at(20000); await x.tick(); }
            assert.deepStrictEqual(got, [], k);
        }
    });

    await t('the search: held 30 s after the owner\'s request; the switch turns it off and is kept', async () => {
        const x = make();
        got.length = 0;
        status(offline({ networks: [net1('Mine', -50, true)] }));
        await x.tick(); x.at(8000);
        await x.w.command({ op: 'forget', ssid: 'Old' });
        got.length = 0;
        await x.tick(); x.at(20000); await x.tick();
        assert.deepStrictEqual(got, [], 'the owner is at it');
        x.at(12000); await x.tick();
        assert.deepStrictEqual(got, [{ op: 'wifi-connect', ssid: 'Mine' }]);
        got.length = 0; x.evs.length = 0;
        x.w.command({ op: 'status' });
        await x.w.command({ op: 'auto', on: false });
        assert.deepStrictEqual(x.evs.map((e) => [e.ev, e.auto, e.ok]), [['wifi_state', true, undefined], ['wifi', undefined, true], ['wifi_state', false, undefined]]);
        for (let i = 0; i < 6; i++) { x.at(60000); await x.tick(); }
        assert.deepStrictEqual(got, [], 'switched off');
        assert.strictEqual(make().w.auto, false, 'kept in state/wifi.json');
        await x.w.command({ op: 'auto', on: true });
        assert.strictEqual(make().w.auto, true);
        x.at(2000); await x.tick();
        assert.strictEqual(got.length, 1, 'on again: at once');
    });

    await t('the search: a new app connection starts it over at once', async () => {
        const x = make();
        got.length = 0;
        status(offline({}));
        await x.tick();
        for (let i = 0; i < 60; i++) { x.at(2000); await x.tick(); }
        const n = got.length;
        x.w.client(true);
        await x.tick();
        assert.strictEqual(got.length, n + 1, 'the owner opened the app: a scan now');
        assert.deepStrictEqual(got[n], { op: 'wifi-scan' });
    });

    await t('the daemon: cap wifi, the command reaches wifi.js, the file is packaged', async () => {
        const comp = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'component.json'), 'utf8'));
        assert.ok(comp.files.some((f) => f.path === 'wifi.js' && f.from === 'wifi.js'), 'wifi.js in component.json files');
        assert.ok(ytdjs.CAPS.indexOf('wifi') >= 0);
        assert.strictEqual(comp.version, ytdjs.VERSION);
        const st = path.join(tmp, 'state'); fs.mkdirSync(st);
        const d = new ytdjs.Daemon({ ramDir: null, cacheDir: path.join(tmp, 'cache'), logDir: path.join(tmp, 'log'), stateDir: st, sock: path.join(tmp, 'ctl.sock'), uplinkDir: dir, ytRequest: async () => ({ status: 500, body: '' }) });
        const evs = [];
        d.emit = (e) => evs.push(e);
        d.log = () => {};
        status(online());
        got.length = 0;
        d.onLine(JSON.stringify({ cmd: 'wifi', op: 'status' }));
        assert.deepStrictEqual([evs[0].ev, evs[0].state, evs[0].wifi.ssid], ['wifi_state', 'online', 'Mine']);
        await d.onLine(JSON.stringify({ cmd: 'wifi', op: 'scan' }));
        assert.deepStrictEqual(got, [{ op: 'wifi-scan' }]);
        assert.deepStrictEqual(evs[1], { ev: 'wifi', op: 'scan', ok: true });
        d.wifi.close();
        try { d.timers.forEach(clearInterval); } catch (e) { /* none */ }
    });

    server.close();
    console.log(results.join('\n'));
    const failed = results.filter((x) => x.indexOf('FAIL') === 0).length;
    console.log(failed ? failed + ' FAILED' : 'all ' + results.length + ' ok');
    process.exit(failed ? 1 : 0);
})();

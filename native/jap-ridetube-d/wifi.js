'use strict';
// wifi.js - the car's Wi-Fi for the app (0.6.2): what the MGU Store's internet uplink (mgu-uplink) says about it, the
// app's requests to it, and a search that keeps going while there is no internet.
//
// YouTube works only while the uplink has a lease (it carries this service's fetch uid). mgu-uplink joins a saved
// network by itself when a scan sees it, but scans seldom once it has been searching a while (10, 20, 40, 80 s, then
// every 2 min). So while there is no internet, Wi-Fi is on and a network is saved, this asks it to scan more often and,
// when the last scan saw saved networks the uplink did not join, joins the strongest of them, the next one a minute
// later if that did not work (two phones' hotspots: the other one). Never while wireless CarPlay or Android Auto holds
// the radio (`wifi.paused`: the uplink keeps its scans short on purpose there), never against a request of the owner's
// (held HOLD_MS after it), and not at all with the app's switch off (state/wifi.json {auto:false}).
//
// The uplink (native/mgu-uplink/README.md in the MGU Store):
//   <dir>/status.json   0644, for everyone: {device, state, error, wifi: {enabled, link, ssid, ip, signal, networks,
//                       saved, scanning, paused, freq, allow5ghz, fiveOnly, backend, error}}; absent: no uplink running
//   <dir>/ctl.sock      root only: one JSON line in, one back ({ok} or {ok:false, error}), one request a connection.
//                       This service is root, so the app's requests come through here (the Store's go through mgu-updater
//                       with its secret, which only the Store has)
//
// To the app (it asked `wifi` op `status` on this connection):
//   {ev:'wifi_state', up, state, kind, name, error, auto, wifi: {...} | null}   on every change, at most every TICK_MS
//   {ev:'wifi', op, ok:true} | {ev:'wifi', op, ok:false, error}                 the answer to each request
// A password goes to the uplink only: no log line names it, nor a network's name.
const fs = require('fs');
const net = require('net');
const path = require('path');

const TICK_MS = 2000;            // status.json read this often
const REQ_MS = 12000;            // a request's answer waited for (the uplink's own deadline is 10 s)
const HOLD_MS = 30000;           // after the owner's request the search leaves Wi-Fi alone this long
const SETTLE_MS = 6000;          // offline this long before a saved network seen is joined by hand
const JOIN_AGAIN_MS = 60000;     // a saved network joined by the search: not again before this
const JOIN_WAIT_MS = 20000;      // after such a join: no scan before this (it is joining)
const SCAN_STEPS = [15000, 15000, 30000, 30000, 60000];   // the search's scans, then every 60 s while offline
const LIST_MAX = 20;
const OPS = ['status', 'scan', 'enable', '5ghz', 'connect', 'forget', 'auto'];

// a network name: 1 to 32 bytes; a password: 8 to 63 printable ASCII characters (the uplink's own rules)
const ssidOk = (s) => typeof s === 'string' && s.length > 0 && Buffer.byteLength(s, 'utf8') <= 32 && !/[\u0000-\u001f]/.test(s);
const pskOk = (s) => typeof s === 'string' && /^[\x20-\x7e]{8,63}$/.test(s);
const bars = (dbm) => (typeof dbm !== 'number' ? 0 : dbm >= -60 ? 3 : dbm >= -72 ? 2 : 1);   // the Store's Strong / Good / Weak

// what the app is told: the uplink's status, its lists cut, the signal as bars (so a dBm or two is no change)
function view(st, auto) {
    if (!st || typeof st !== 'object') return { up: false, auto: auto };
    const w = st.wifi && typeof st.wifi === 'object' ? st.wifi : null, d = st.device && typeof st.device === 'object' ? st.device : null;
    const str = (x, n) => (typeof x === 'string' ? x.slice(0, n || 120) : null);
    const out = { up: true, state: str(st.state, 20), kind: d ? str(d.kind, 12) : null, name: d ? str(d.name, 64) : null, error: str(st.error, 200), auto: auto, wifi: null };
    if (w) {
        const nets = (Array.isArray(w.networks) ? w.networks : []).filter((n) => n && ssidOk(n.ssid)).slice(0, LIST_MAX)
            .map((n) => ({ ssid: n.ssid, bars: bars(n.signal), secure: !!n.secure, saved: !!n.saved, current: !!n.current }));
        out.wifi = {
            enabled: !!w.enabled, link: str(w.link, 20), ssid: str(w.ssid, 64), ip: str(w.ip, 40), bars: bars(w.signal),
            freq: typeof w.freq === 'number' ? w.freq : null, paused: str(w.paused, 20), scanning: !!w.scanning, error: str(w.error, 200),
            allow5ghz: typeof w.allow5ghz === 'boolean' ? w.allow5ghz : null, fiveOnly: !!w.fiveOnly, networks: nets,
            saved: (Array.isArray(w.saved) ? w.saved : []).filter(ssidOk).slice(0, LIST_MAX),
        };
    }
    return out;
}

// o = { log(line), emit(obj), dir (/run/mgu-uplink), stateFile, now() }
function Wifi(o) {
    this.o = o;
    this.log = o.log || function () {};
    this.now = o.now || Date.now;
    this.dir = o.dir || '/run/mgu-uplink';
    this.auto = true;
    try { this.auto = JSON.parse(fs.readFileSync(o.stateFile, 'utf8')).auto !== false; } catch (e) { /* none yet: on */ }
    this.watching = false;      // the app asked for the state on this connection
    this.said = null;           // the state last sent to it
    this.st = null;             // status.json last read
    this.timer = null;
    this.busy = 0;              // requests on their way
    this.heldAt = 0;            // the owner's last request
    this.offSince = null;       // offline since (the search runs)
    this.step = 0; this.scanAt = 0;
    this.tried = {};            // ssid -> when the search last joined it
    this.joins = 0; this.scans = 0;
    this.lastLink = null;
}

Wifi.prototype.start = function () {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { this.log('wifi: ' + e.message); } }, this.o.tickMs || TICK_MS);
    if (this.timer.unref) this.timer.unref();
    this.tick();
};
Wifi.prototype.close = function () { clearInterval(this.timer); this.timer = null; };

Wifi.prototype.read = function () {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, 'status.json'), 'utf8')); } catch (e) { return null; }
};

// a new app connection: nothing said to it yet; and a fresh search (the owner is looking at the car)
Wifi.prototype.client = function (on) {
    this.watching = false; this.said = null;
    if (on) { this.step = 0; this.scanAt = 0; }
};

Wifi.prototype.tell = function (force) {
    if (!this.watching) return;
    const v = view(this.st, this.auto), s = JSON.stringify(v);
    if (!force && s === this.said) return;
    this.said = s;
    this.o.emit(Object.assign({ ev: 'wifi_state' }, v));
};

Wifi.prototype.tick = function () {
    this.st = this.read();
    this.tell(false);
    this.search(this.now());
};

// the search (above). One step a tick at most, one request on its way at most
Wifi.prototype.search = function (now) {
    const st = this.st, w = st && st.wifi;
    const off = st && st.state !== 'online';
    if (!off) { this.offSince = null; this.step = 0; this.scanAt = 0; this.tried = {}; this.lastLink = null; return; }
    if (this.offSince === null) { this.offSince = now; this.step = 0; this.scanAt = now + SETTLE_MS; }
    if (!this.auto || !w || !w.enabled || w.paused || this.busy) return;
    if (!Array.isArray(w.saved) || !w.saved.length) return;
    if (w.link !== this.lastLink) { this.lastLink = w.link; if (w.link === 'idle' || w.link === 'scanning') { this.step = 0; this.scanAt = Math.max(this.scanAt, now + SETTLE_MS); } }
    if (w.link !== 'idle' && w.link !== 'scanning') return;      // connecting, connected (DHCP, another device), off, unavailable, failed
    if (now - this.heldAt < HOLD_MS) return;
    if (now - this.offSince >= SETTLE_MS) {
        const seen = (Array.isArray(w.networks) ? w.networks : []).filter((n) => n && n.saved && !n.current && ssidOk(n.ssid))
            .sort((a, b) => (typeof b.signal === 'number' ? b.signal : -200) - (typeof a.signal === 'number' ? a.signal : -200));
        const pick = seen.find((n) => !(now - (this.tried[n.ssid] || -Infinity) < JOIN_AGAIN_MS));
        if (pick) {
            this.tried[pick.ssid] = now;
            this.scanAt = now + JOIN_WAIT_MS;
            this.joins++;
            this.log('wifi search: joining a saved network the scan saw (' + seen.length + ' saved in range)');
            return this.send({ op: 'wifi-connect', ssid: pick.ssid }).then((r) => { if (!r.ok) this.log('wifi search: join refused'); });
        }
    }
    if (w.scanning || now < this.scanAt) return;
    this.scanAt = now + SCAN_STEPS[Math.min(this.step, SCAN_STEPS.length - 1)];
    this.step++;
    this.scans++;
    return this.send({ op: 'wifi-scan' }).then((r) => { if (!r.ok) this.log('wifi search: scan refused'); });
};

// one request to the uplink -> {ok, error?}; never rejects
Wifi.prototype.send = function (req) {
    this.busy++;
    return new Promise((resolve) => {
        let done = false, buf = '';
        const end = (r) => { if (done) return; done = true; this.busy--; clearTimeout(t); try { c.destroy(); } catch (e) { /* gone */ } resolve(r); };
        const c = net.connect(path.join(this.dir, 'ctl.sock'));
        const t = setTimeout(() => end({ ok: false, error: 'the uplink gave no answer' }), this.o.reqMs || REQ_MS);
        c.setEncoding('utf8');
        c.on('connect', () => c.write(JSON.stringify(req) + '\n'));
        c.on('data', (d) => {
            buf += d;
            const i = buf.indexOf('\n');
            if (i < 0 && buf.length < 4096) return;
            let r = null;
            try { r = JSON.parse(buf.slice(0, i < 0 ? buf.length : i)); } catch (e) { r = null; }
            end(r && r.ok === true ? { ok: true } : { ok: false, error: r && typeof r.error === 'string' ? r.error.slice(0, 200) : 'bad answer' });
        });
        c.on('error', (e) => end({ ok: false, error: e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'no uplink' : e.code === 'EACCES' ? 'not allowed' : 'failed' }));
        c.on('close', () => end({ ok: false, error: 'the uplink gave no answer' }));
    });
};

// the app's `wifi` {op, on?, ssid?, psk?}
Wifi.prototype.command = function (m) {
    const op = m.op, emit = this.o.emit;
    const no = (error) => emit({ ev: 'wifi', op: OPS.indexOf(op) >= 0 ? op : null, ok: false, error: error });
    if (OPS.indexOf(op) < 0) return no('unknown op');
    if (op === 'status') { this.watching = true; this.st = this.read(); this.tell(true); return undefined; }
    if (op === 'auto') {
        if (typeof m.on !== 'boolean') return no('on: true or false');
        this.auto = m.on;
        try { fs.writeFileSync(this.o.stateFile + '.tmp', JSON.stringify({ auto: this.auto })); fs.renameSync(this.o.stateFile + '.tmp', this.o.stateFile); } catch (e) { this.log('wifi: ' + e.message); }
        this.log('wifi search ' + (this.auto ? 'on' : 'off'));
        if (this.auto) { this.step = 0; this.scanAt = 0; }
        emit({ ev: 'wifi', op: op, ok: true });
        this.tell(true);
        return undefined;
    }
    let req;
    if (op === 'scan') req = { op: 'wifi-scan' };
    else if (op === 'enable' || op === '5ghz') {
        if (typeof m.on !== 'boolean') return no('on: true or false');
        req = { op: op === 'enable' ? 'wifi-enable' : 'wifi-5ghz', on: m.on };
    } else {
        if (!ssidOk(m.ssid)) return no('bad network name');
        req = { op: op === 'connect' ? 'wifi-connect' : 'wifi-forget', ssid: m.ssid };
        if (op === 'connect' && m.psk !== undefined && m.psk !== null && m.psk !== '') {
            if (!pskOk(m.psk)) return no('the password: 8 to 63 letters, digits or signs');
            req.psk = m.psk;
        }
    }
    this.heldAt = this.now();
    if (op === 'connect' || op === 'enable') { this.tried = {}; this.step = 0; this.scanAt = this.now() + HOLD_MS; }
    return this.send(req).then((r) => {
        this.log('wifi ' + op + (op === 'enable' || op === '5ghz' ? (m.on ? ' on' : ' off') : '') + (op === 'connect' ? (req.psk ? ' (password)' : ' (saved)') : '') + (r.ok ? ': ok' : ': refused'));
        emit(r.ok ? { ev: 'wifi', op: op, ok: true } : { ev: 'wifi', op: op, ok: false, error: r.error });
        this.st = this.read();
        this.tell(false);
    });
};

module.exports = { Wifi: Wifi, view: view, bars: bars, ssidOk: ssidOk, pskOk: pskOk, TICK_MS: TICK_MS, HOLD_MS: HOLD_MS, SETTLE_MS: SETTLE_MS, JOIN_AGAIN_MS: JOIN_AGAIN_MS, SCAN_STEPS: SCAN_STEPS };
